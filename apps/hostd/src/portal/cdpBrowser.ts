import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { stateDir } from "@herdr-pocket/update";
import { WebSocket } from "ws";
import {
  brandEnv,
  type BrowserCursorOverlay,
  type BrowserNetworkBodyResult,
  type BrowserNetworkEntry,
  type PortalFramePayload,
  type PortalInputAction,
} from "@herdr-pocket/protocol";
import { CONFIG_DIR } from "../config.ts";
import { findPrograms } from "../create.ts";
import { HUMAN_INPUT_CDP_TIMEOUT_MS, HumanInputLane, HumanInputTimeoutError, resolveHumanInputViewport, withBoundedViewportFlush, type HumanInputBudget, type HumanInputLaneStats } from "./humanInputLane.ts";
import { findChromiumBinary, resolvePlaywrightBrowserRoots, type FindChromiumOptions } from "./chromiumDiscovery.ts";
import { downscaleJpegToFit } from "./thumbResize.ts";
import { CdpPoolIdleSupervisor, CdpSessionIdleController, collectPortalRuntimeStats, PORTAL_POOL_IDLE_SHUTDOWN_MS, type PortalRuntimeStats } from "./cdpIdleLifecycle.ts";

export { findChromiumBinary, resolvePlaywrightBrowserRoots, type FindChromiumOptions };

export interface RunningCefEndpoint {
  wsEndpoint: string;
  host: string;
  controlPort: number;
  cdpPort: number;
  token: string;
  profileDir: string;
  cefVersion?: string;
  proprietaryCodecs?: boolean;
}

export interface CefTabRef {
  tabId?: string;
  spaceId?: string;
  targetId?: string;
  openerTabId?: string;
}

/**
 * The CEF tab that belongs to a browser space: its own tab id first, then any tab of the space.
 * Popup windows a page opened (`openerTabId`) share the space id but are never the space's tab.
 */
export function pickOwnCefTab(tabs: CefTabRef[], spaceId: string): CefTabRef | null {
  const own = tabs.filter((t) => !t.openerTabId);
  return own.find((t) => t.tabId === spaceId) ?? own.find((t) => t.spaceId === spaceId) ?? null;
}

/**
 * Probes `~/.config/herdr-pocket/cef-bridge.json` (written by the standalone CEF 158 plugin
 * `plugins/pocket/ai-browser/cef`) and returns its live CDP endpoint when running.
 */
export async function discoverRunningCefCdpEndpoint(
  bridgePath = join(CONFIG_DIR, "cef-bridge.json"),
): Promise<RunningCefEndpoint | null> {
  if (!existsSync(bridgePath)) return null;
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(readFileSync(bridgePath, "utf8")) as Record<string, unknown>;
  } catch {
    return null;
  }
  const controlPort = Number(raw.controlPort);
  const cdpPort = Number(raw.cdpPort);
  const token = typeof raw.token === "string" ? raw.token.trim() : "";
  if (!Number.isInteger(controlPort) || controlPort < 1 || !Number.isInteger(cdpPort) || cdpPort < 1 || !token) {
    return null;
  }
  try {
    const res = await fetch(`http://127.0.0.1:${controlPort}/v1/health`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(700),
    });
    if (!res.ok) return null;
    const health = (await res.json()) as {
      ok?: boolean;
      cdpPort?: number;
      cdpWsUrl?: string;
      profileDir?: string;
      cefVersion?: string;
      proprietaryCodecs?: boolean;
    };
    const ws = typeof health.cdpWsUrl === "string" && health.cdpWsUrl.startsWith("ws://")
      ? health.cdpWsUrl
      : typeof raw.cdpWsUrl === "string" && raw.cdpWsUrl.startsWith("ws://")
        ? raw.cdpWsUrl
        : null;
    if (!health.ok || !ws) return null;
    return {
      wsEndpoint: ws,
      host: `127.0.0.1:${health.cdpPort || cdpPort}`,
      controlPort,
      cdpPort: health.cdpPort || cdpPort,
      token,
      profileDir: health.profileDir || (typeof raw.profileDir === "string" ? raw.profileDir : ""),
      cefVersion: health.cefVersion,
      ...(typeof health.proprietaryCodecs === "boolean"
        ? { proprietaryCodecs: health.proprietaryCodecs }
        : {}),
    };
  } catch {
    return null;
  }
}

export interface BrowserMediaCapabilities {
  proprietaryCodecs: boolean;
  h264: boolean;
  aac: boolean;
  hevc: boolean;
  vp9: boolean;
  av1: boolean;
  engine: "system-chromium" | "cef" | "headless-shell" | "chromium" | "unknown";
}

export type BrowserMediaTargetInput =
  | string
  | {
      bin?: string | null;
      engine?: string | null;
      cefVersion?: string;
      proprietaryCodecs?: boolean;
    }
  | null
  | undefined;

export function classifyBrowserMediaCapabilities(
  binOrEngine: BrowserMediaTargetInput,
): BrowserMediaCapabilities {
  if (!binOrEngine) {
    return {
      proprietaryCodecs: false,
      h264: false,
      aac: false,
      hevc: false,
      vp9: false,
      av1: false,
      engine: "unknown",
    };
  }

  let bin = "";
  let engineHint = "";
  let hasCefVersion = false;
  let explicitProprietary: boolean | undefined;

  if (typeof binOrEngine === "string") {
    bin = binOrEngine.trim();
  } else if (typeof binOrEngine === "object") {
    bin = typeof binOrEngine.bin === "string" ? binOrEngine.bin.trim() : "";
    engineHint = typeof binOrEngine.engine === "string" ? binOrEngine.engine.trim().toLowerCase() : "";
    hasCefVersion = typeof binOrEngine.cefVersion === "string" && binOrEngine.cefVersion.trim().length > 0;
    if (typeof binOrEngine.proprietaryCodecs === "boolean") {
      explicitProprietary = binOrEngine.proprietaryCodecs;
    }
  }

  const normalized = bin.replace(/\\/g, "/");
  const lower = normalized.toLowerCase();

  if (engineHint === "headless-shell" || /headless[_-]?shell/.test(lower)) {
    const prop = explicitProprietary === true;
    return {
      proprietaryCodecs: prop,
      h264: prop,
      aac: prop,
      hevc: prop,
      vp9: true,
      av1: true,
      engine: "headless-shell",
    };
  }

  if (
    engineHint === "cef" ||
    hasCefVersion ||
    /\bherdr-pocket-cef\b/.test(lower) ||
    /(?:^|\/|\s)cef(?:\b|$)/.test(lower)
  ) {
    const prop = explicitProprietary === true;
    return {
      proprietaryCodecs: prop,
      h264: prop,
      aac: prop,
      hevc: prop,
      vp9: true,
      av1: true,
      engine: "cef",
    };
  }

  const isPlaywrightOrTesting =
    lower.includes("ms-playwright") ||
    lower.includes("chrome for testing") ||
    lower.includes("chromium_headless_shell");

  const isSystemBrandedChromium =
    !isPlaywrightOrTesting &&
    (engineHint === "system-chromium" ||
      /google\s+chrome/.test(lower) ||
      /(?:^|\/)google-chrome(?:-(?:stable|beta|unstable))?$/.test(lower) ||
      /\/google\/chrome\/application\/chrome\.exe$/.test(lower) ||
      /microsoft\s+edge/.test(lower) ||
      /(?:^|\/)microsoft-edge(?:-(?:stable|beta|dev))?$/.test(lower) ||
      /(?:^|\/)msedge(?:\.exe)?$/.test(lower) ||
      /brave\s+browser/.test(lower) ||
      /brave-browser/.test(lower) ||
      /(?:^|\/)brave(?:\.exe)?$/.test(lower) ||
      /\/arc\.app\//.test(lower) ||
      /(?:^|\/)arc(?:\.exe)?$/.test(lower));

  if (isSystemBrandedChromium) {
    const prop = explicitProprietary !== false;
    return {
      proprietaryCodecs: prop,
      h264: prop,
      aac: prop,
      hevc: prop,
      vp9: true,
      av1: true,
      engine: "system-chromium",
    };
  }

  if (
    engineHint === "chromium" ||
    isPlaywrightOrTesting ||
    /chromium/.test(lower) ||
    /(?:^|\/)chrome(?:\.exe)?$/.test(lower)
  ) {
    const prop = explicitProprietary === true;
    return {
      proprietaryCodecs: prop,
      h264: prop,
      aac: prop,
      hevc: prop,
      vp9: true,
      av1: true,
      engine: "chromium",
    };
  }

  const prop = explicitProprietary === true;
  return {
    proprietaryCodecs: prop,
    h264: prop,
    aac: prop,
    hevc: prop,
    vp9: false,
    av1: false,
    engine: "unknown",
  };
}

export type CdpBrowserEnginePreference = "auto" | "system" | "cef";

export type SelectedCdpBrowserBackend =
  | { kind: "system"; bin: string }
  | { kind: "cef"; endpoint: RunningCefEndpoint & { proprietaryCodecs?: boolean } }
  | { kind: "fallback"; bin: string }
  | null;

export function selectCdpBrowserBackend(input: {
  explicitChromeBin?: string | null;
  enginePreference?: CdpBrowserEnginePreference | string | null;
  cefEndpoint?: (RunningCefEndpoint & { proprietaryCodecs?: boolean }) | null;
  fullCodecSystemBin?: string | null;
  fallbackChromiumBin?: string | null;
}): SelectedCdpBrowserBackend {
  const explicit = typeof input.explicitChromeBin === "string" ? input.explicitChromeBin.trim() : "";
  if (explicit) {
    return { kind: "system", bin: explicit };
  }

  const pref = typeof input.enginePreference === "string" ? input.enginePreference.trim().toLowerCase() : "auto";
  const cef = input.cefEndpoint ?? null;
  const sysBin = typeof input.fullCodecSystemBin === "string" ? input.fullCodecSystemBin.trim() : "";
  const fallbackBin = typeof input.fallbackChromiumBin === "string" ? input.fallbackChromiumBin.trim() : "";

  if (pref === "cef") {
    if (cef) return { kind: "cef", endpoint: cef };
    if (sysBin) return { kind: "system", bin: sysBin };
    if (fallbackBin) return { kind: "fallback", bin: fallbackBin };
    return null;
  }

  if (pref === "system") {
    if (sysBin) return { kind: "system", bin: sysBin };
    if (fallbackBin) return { kind: "fallback", bin: fallbackBin };
    if (cef) return { kind: "cef", endpoint: cef };
    return null;
  }

  // Default / "auto": prefer full-codec CEF when available, otherwise full-codec system Chrome/Edge/Brave/Arc,
  // falling back cleanly to stock CEF or any fallback Chromium binary.
  if (cef?.proprietaryCodecs === true) {
    return { kind: "cef", endpoint: cef };
  }
  if (sysBin) {
    return { kind: "system", bin: sysBin };
  }
  if (cef) {
    return { kind: "cef", endpoint: cef };
  }
  if (fallbackBin) {
    return { kind: "fallback", bin: fallbackBin };
  }
  return null;
}

const DEFAULT_CLEAN_CHROME_VERSION = "144.0.7559.133";

/**
 * Bare comma-separated language tags for CDP `Emulation.setUserAgentOverride.acceptLanguage`.
 * Chromium appends `;q=` weights itself — passing weights here produces malformed double-q headers.
 */
export const DEFAULT_ACCEPT_LANGUAGE = "zh-CN,zh,en-US,en";

/**
 * Minimal stealth bootstrap injected via `Page.addScriptToEvaluateOnNewDocument`:
 * defines `webdriver` returning `undefined` on `Navigator.prototype` (never as an own property on
 * `navigator`) and avoids injecting a fake empty `window.chrome.runtime = {}` object.
 */
export const STEALTH_NEW_DOCUMENT_SCRIPT =
  "try{const proto=(typeof Navigator!=='undefined'&&Navigator.prototype)||Object.getPrototypeOf(navigator);if(proto){Object.defineProperty(proto,'webdriver',{get:()=>undefined,configurable:true});}}catch(_e){}";

// The process switch silences the output device, but pages still see unmuted media and
// Web Audio / detached `new Audio()` effects (especially in CEF or headed sessions).
// Inject into the main world, guard idempotently, and respect `window.__pocketAudioMuted !== false`.
export const MUTE_MEDIA_SCRIPT = `(() => {
  const g = typeof window !== 'undefined' ? window : globalThis;
  if (!g) return;
  if (typeof g.__pocketAudioMuted === 'undefined') {
    g.__pocketAudioMuted = true;
  }
  const isMuted = () => g.__pocketAudioMuted !== false;
  if (g.__pocketAudioGuardInstalled) {
    if (typeof g.__pocketEnforceAudioMute === 'function') g.__pocketEnforceAudioMute();
    return;
  }
  g.__pocketAudioGuardInstalled = true;

  const trackedMedia = new Set();
  const savedMediaState = new WeakMap();
  const trackedContexts = new Set();
  const contextWantedResume = new WeakSet();

  function silenceMedia(media) {
    if (!media || typeof media !== 'object') return;
    trackedMedia.add(media);
    if (!isMuted()) return;
    if (!savedMediaState.has(media)) {
      savedMediaState.set(media, {
        muted: Boolean(media.muted),
        volume: typeof media.volume === 'number' && Number.isFinite(media.volume) ? media.volume : 1,
      });
    }
    try { media.defaultMuted = true; } catch {}
    try { if (!media.muted) media.muted = true; } catch {}
    try { if (media.volume !== 0) media.volume = 0; } catch {}
  }

  function restoreMedia(media) {
    const prev = savedMediaState.get(media);
    if (!prev) return;
    try { media.defaultMuted = prev.muted; } catch {}
    try { media.muted = prev.muted; } catch {}
    try { media.volume = prev.volume; } catch {}
  }

  function suspendContext(ctx) {
    if (!ctx || typeof ctx.suspend !== 'function') return;
    try {
      if (ctx.state !== 'closed' && ctx.state !== 'suspended') {
        const res = ctx.suspend();
        if (res && typeof res.catch === 'function') res.catch(() => {});
      }
    } catch {}
  }

  function enforceAll() {
    if (isMuted()) {
      for (const media of trackedMedia) silenceMedia(media);
      if (typeof document !== 'undefined' && typeof document.querySelectorAll === 'function') {
        try { document.querySelectorAll('audio,video').forEach(silenceMedia); } catch {}
      }
      for (const ctx of trackedContexts) suspendContext(ctx);
    } else {
      for (const media of trackedMedia) restoreMedia(media);
      for (const ctx of trackedContexts) {
        if (contextWantedResume.has(ctx) && ctx.state === 'suspended' && typeof ctx.__pocketOrigResume === 'function') {
          try {
            const res = ctx.__pocketOrigResume();
            if (res && typeof res.catch === 'function') res.catch(() => {});
          } catch {}
        }
      }
    }
  }

  g.__pocketEnforceAudioMute = enforceAll;
  g.__pocketSetAudioMuted = (muted) => {
    g.__pocketAudioMuted = muted !== false;
    enforceAll();
  };

  // Wrap HTMLMediaElement.prototype.play to silence detached \`new Audio(...)\` SFX too.
  if (typeof HTMLMediaElement !== 'undefined' && HTMLMediaElement.prototype && typeof HTMLMediaElement.prototype.play === 'function') {
    const origPlay = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function (...args) {
      if (isMuted()) silenceMedia(this);
      return origPlay.apply(this, args);
    };
  }

  // Wrap AudioContext / webkitAudioContext to keep Web Audio silent while muted.
  function wrapAudioContextCtor(name) {
    const OrigCtor = g[name];
    if (typeof OrigCtor !== 'function') return;
    const Wrapped = function (...args) {
      const ctx = new OrigCtor(...args);
      trackedContexts.add(ctx);
      if (typeof ctx.resume === 'function') {
        const origResume = ctx.resume.bind(ctx);
        ctx.__pocketOrigResume = origResume;
        ctx.resume = function () {
          contextWantedResume.add(ctx);
          if (isMuted()) {
            suspendContext(ctx);
            return Promise.resolve();
          }
          return origResume();
        };
      }
      if (typeof ctx.close === 'function') {
        const origClose = ctx.close.bind(ctx);
        ctx.close = function () {
          trackedContexts.delete(ctx);
          return origClose();
        };
      }
      if (isMuted()) {
        contextWantedResume.add(ctx);
        suspendContext(ctx);
      }
      return ctx;
    };
    try {
      Wrapped.prototype = OrigCtor.prototype;
      Object.setPrototypeOf(Wrapped, OrigCtor);
    } catch {}
    try { g[name] = Wrapped; } catch {}
  }
  wrapAudioContextCtor('AudioContext');
  wrapAudioContextCtor('webkitAudioContext');

  // Guard Web Speech API utterances while muted.
  try {
    if (g.speechSynthesis && typeof g.speechSynthesis.speak === 'function') {
      const origSpeak = g.speechSynthesis.speak.bind(g.speechSynthesis);
      g.speechSynthesis.speak = function (utterance) {
        if (isMuted()) return;
        return origSpeak(utterance);
      };
    }
  } catch {}

  function scan(node) {
    if (!node) return;
    if (typeof HTMLMediaElement !== 'undefined' && node instanceof HTMLMediaElement) silenceMedia(node);
    if (typeof node.querySelectorAll === 'function') {
      try { node.querySelectorAll('audio,video').forEach(silenceMedia); } catch {}
    }
  }

  if (typeof document !== 'undefined') {
    const onMediaEvent = (ev) => {
      if (!isMuted()) return;
      const t = ev && ev.target;
      if (typeof HTMLMediaElement !== 'undefined' && t instanceof HTMLMediaElement) {
        silenceMedia(t);
      }
    };
    for (const evName of ['play', 'playing', 'volumechange', 'loadedmetadata']) {
      try { document.addEventListener(evName, onMediaEvent, true); } catch {}
    }
    if (typeof MutationObserver === 'function') {
      try {
        new MutationObserver((records) => {
          for (const record of records) {
            for (const node of record.addedNodes) {
              if (node && node.nodeType === 1) scan(node);
            }
          }
        }).observe(document, { childList: true, subtree: true });
      } catch {}
    }
    scan(document);
  }
})();`;

function defaultPlatformUa(platform: NodeJS.Platform, version = DEFAULT_CLEAN_CHROME_VERSION): string {
  if (platform === "darwin") {
    return `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${version} Safari/537.36`;
  }
  if (platform === "win32") {
    return `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${version} Safari/537.36`;
  }
  return `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${version} Safari/537.36`;
}

export function buildCleanChromiumUserAgent(
  rawUa?: string | null,
  platform: NodeJS.Platform = process.platform,
): string {
  const trimmed = typeof rawUa === "string" ? rawUa.trim() : "";
  if (!trimmed) {
    return defaultPlatformUa(platform);
  }
  const cleaned = trimmed
    .replace(/HeadlessChrome\//gi, "Chrome/")
    .replace(/HeadlessChrome\b/gi, "Chrome")
    .replace(/\bHeadless(?:\/\S+)?\s*/gi, "")
    .replace(/headless/gi, "")
    .replace(/\s{2,}/g, " ")
    .trim();
  if (!cleaned || !/\bChrome\/\d+\./.test(cleaned)) {
    return defaultPlatformUa(platform);
  }
  return cleaned;
}

/**
 * Resolves a real, Headless-free User-Agent and matching Client Hints metadata from CDP
 * `Browser.getVersion` (`userAgent` + `product`), falling back to a modern Chrome UA only when
 * `Browser.getVersion` is unavailable or returns no Chrome version.
 */
export function resolveUaFromBrowserVersion(
  ver?: { userAgent?: unknown; product?: unknown } | null,
  platform: NodeJS.Platform = process.platform,
): { cleanUa: string; userAgentMetadata: ChromiumClientHintsMetadata } {
  const rawUa = typeof ver?.userAgent === "string" ? ver.userAgent.trim() : "";
  const rawProduct = typeof ver?.product === "string" ? ver.product.trim() : "";
  const productVer = /(?:HeadlessChrome|Chrome)\/(\d+\.\d+\.\d+\.\d+)/i.exec(rawProduct)?.[1];

  let cleanUa: string;
  if (rawUa) {
    cleanUa = buildCleanChromiumUserAgent(rawUa, platform);
    if (productVer) {
      cleanUa = cleanUa.replace(/\bChrome\/\d+(?:\.\d+){1,3}\b/, `Chrome/${productVer}`);
    }
  } else if (productVer) {
    cleanUa = defaultPlatformUa(platform, productVer);
  } else {
    cleanUa = buildCleanChromiumUserAgent("", platform);
  }

  return {
    cleanUa,
    userAgentMetadata: buildChromiumClientHintsMetadata(cleanUa, platform),
  };
}

export interface ChromiumClientHintsMetadata {
  brands: Array<{ brand: string; version: string }>;
  fullVersionList: Array<{ brand: string; version: string }>;
  fullVersion: string;
  platform: string;
  platformVersion: string;
  architecture: string;
  model: "";
  mobile: false;
  bitness: "64";
  wow64: false;
}

export function buildChromiumClientHintsMetadata(
  cleanUa: string,
  platform: NodeJS.Platform = process.platform,
): ChromiumClientHintsMetadata {
  const safeUa = buildCleanChromiumUserAgent(cleanUa, platform);
  const verMatch = /\bChrome\/(\d+)(?:\.(\d+\.\d+\.\d+))?/.exec(safeUa);
  const major = verMatch?.[1] ?? DEFAULT_CLEAN_CHROME_VERSION.split(".")[0]!;
  const fullVersion = verMatch?.[2] ? `${major}.${verMatch[2]}` : `${major}.0.0.0`;

  const hintsPlatform =
    platform === "darwin" ? "macOS" : platform === "win32" ? "Windows" : "Linux";
  const platformVersion =
    platform === "darwin" ? "15.0.0" : platform === "win32" ? "15.0.0" : "6.6.0";
  const architecture =
    platform === "win32" ? "x86" : process.arch === "arm64" ? "arm" : "x86";

  return {
    brands: [
      { brand: "Chromium", version: major },
      { brand: "Google Chrome", version: major },
      { brand: "Not:A-Brand", version: "24" },
    ],
    fullVersionList: [
      { brand: "Chromium", version: fullVersion },
      { brand: "Google Chrome", version: fullVersion },
      { brand: "Not:A-Brand", version: "24.0.0.0" },
    ],
    fullVersion,
    platform: hintsPlatform,
    platformVersion,
    architecture,
    model: "",
    mobile: false,
    bitness: "64",
    wow64: false,
  };
}

export function buildChromiumLaunchArgs(opts: {
  isHeadlessShell: boolean;
  runtimeDir: string;
  viewportW: number;
  viewportH: number;
  needsNoSandbox: boolean;
  userAgent?: string;
  headed?: boolean;
  backingScale?: 1 | 2;
  muteAudio?: boolean;
  forceMuteHeaded?: boolean;
  platform?: NodeJS.Platform;
}): string[] {
  const headed = Boolean(opts.headed);
  const platform = opts.platform ?? process.platform;
  const rawUa = typeof opts.userAgent === "string" ? opts.userAgent.trim() : "";
  const cleanUa = rawUa ? buildCleanChromiumUserAgent(rawUa) : "";
  const shouldMute = (opts.forceMuteHeaded === true || !headed) && opts.muteAudio !== false;
  return [
    ...(!headed && !opts.isHeadlessShell ? ["--headless=new", "--no-startup-window"] : []),
    ...(!headed && platform === "darwin" ? ["--use-mock-keychain"] : []),
    ...(!headed && opts.backingScale === 2 ? ["--force-device-scale-factor=2"] : []),
    "--remote-debugging-port=0",
    `--user-data-dir=${opts.runtimeDir}`,
    ...(cleanUa ? [`--user-agent=${cleanUa}`] : []),
    "--lang=zh-CN",
    "--autoplay-policy=no-user-gesture-required",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-timer-throttling",
    "--disable-backgrounding-occluded-windows",
    "--disable-renderer-backgrounding",
    "--disable-ipc-flooding-protection",
    "--disable-popup-blocking",
    "--enable-gpu-rasterization",
    "--disable-blink-features=AutomationControlled",
    "--disable-features=PasswordManager,AutofillServerCommunication,Translate",
    "--hide-scrollbars",
    ...(shouldMute ? ["--mute-audio"] : []),
    `--window-size=${opts.viewportW},${opts.viewportH}`,
    ...(opts.needsNoSandbox ? ["--no-sandbox", "--disable-dev-shm-usage"] : []),
    ...(opts.isHeadlessShell && !headed ? ["about:blank"] : []),
  ];
}

const VIEWPORT_W = 1280;
const VIEWPORT_H = 820;
const IDLE_SHUTDOWN_MS = PORTAL_POOL_IDLE_SHUTDOWN_MS;
export const MAX_NETWORK_ENTRIES = 1000;
export const DEFAULT_MAX_BODY_CHARS = 2 * 1024 * 1024;
export const MAX_BODY_CHARS_HARD_CAP = 16 * 1024 * 1024;
/** Continuous quiet window for `waitForLoadState("networkidle")` (Playwright-aligned). */
export const NETWORK_IDLE_QUIET_MS = 500;
/** Max unused anonymous blank BrowserContext+Target pairs kept pre-warmed for ephemeral spaces. */
export const MAX_WARM_ANONYMOUS_CONTEXTS = 2;
/** Default per-command CDP timeout (ms) for general control/emulation commands. */
const CDP_DEFAULT_COMMAND_TIMEOUT_MS = 12_000;
/** Compact default timeout for `Runtime.evaluate` so heavy SPA pages fail fast instead of stalling batches 45s+. */
export const CDP_EVAL_DEFAULT_TIMEOUT_MS = 6_000;
/** Shorter timeout for auxiliary page probes (auth-gate, scroll hooks, nav checks). */
export const CDP_EVAL_AUXILIARY_TIMEOUT_MS = 3_500;
/** Max concurrent `Runtime.evaluate` executions per CDP session so main-thread JS does not pile up. */
export const CDP_EVAL_MAX_CONCURRENT = 2;
/** Delay after which a slow `Runtime.evaluate` pauses live screencast to relieve Chromium compositor/main-thread load. */
export const CDP_EVAL_SLOW_RELIEF_MS = 2_000;
/** Maximum wait time to acquire an `evalSemaphore` slot before failing fast. */
export const CDP_EVAL_QUEUE_MAX_WAIT_MS = 4_000;
/** Compact timeout for `Network.getResponseBody` so unfinished or evicted buffers never hang 12-15s. */
export const CDP_NET_BODY_TIMEOUT_MS = 4_000;
/** Max concurrent `Network.getResponseBody` CDP calls per session. */
export const CDP_NET_BODY_MAX_CONCURRENT = 2;
/** Compact timeout for lightweight DOM/AX fallback snapshot when `Runtime.evaluate` times out. */
export const CDP_LIGHTWEIGHT_FALLBACK_TIMEOUT_MS = 3_000;
/** Hard cap on remembered evicted network request IDs so repeated evicted lookups fail fast in O(1). */
const MAX_EVICTED_NETWORK_IDS = 1_024;
/** Maximum cookies dispatched per `Storage.setCookies` CDP batch. */
export const COOKIE_SYNC_BATCH_CHUNK_SIZE = 200;
/** Hard cap on tracked per-profile SHA-256 cookie digest caches inside a pool. */
export const MAX_COOKIE_DIGEST_PROFILES = 32;
/** Hard cap on remembered per-cookie SHA-256 digests within a single profile cache. */
export const MAX_COOKIE_DIGEST_ENTRIES_PER_PROFILE = 16_384;
const STREAMING_NET_RESOURCE_TYPES = new Set(["websocket", "eventsource", "media"]);
const STREAMING_NET_MIME_RE = /(?:text\/event-stream|multipart\/x-mixed-replace|application\/grpc|^(?:video|audio)\/)/i;
const NO_BODY_HTTP_STATUSES = new Set([204, 205, 304]);

export interface NetworkBodyEligibility {
  eligible: boolean;
  code?: "NETWORK_BODY_FAILED" | "NETWORK_BODY_INFLIGHT" | "NETWORK_BODY_STREAMING" | "NETWORK_BODY_EVICTED";
  reason?: string;
}

/**
 * Pre-validates whether a buffered network request can safely invoke CDP `Network.getResponseBody`.
 * Rejects unfinished, failed, streaming (SSE/WebSocket/media), and no-content (204/304) entries
 * immediately with actionable guidance instead of hanging 12-15s inside Chromium.
 */
export function classifyNetworkBodyEligibility(
  meta: Pick<BrowserNetworkEntry, "completed" | "failed" | "errorText" | "resourceType" | "mimeType" | "status"> | undefined,
): NetworkBodyEligibility {
  if (!meta) return { eligible: true };
  if (meta.failed) {
    return {
      eligible: false,
      code: "NETWORK_BODY_FAILED",
      reason: `该网络请求已失败（${meta.errorText || "failed"}），无响应正文；请改用 network.list 查看状态或重新触发请求`,
    };
  }
  if (!meta.completed) {
    return {
      eligible: false,
      code: "NETWORK_BODY_INFLIGHT",
      reason: "该网络请求尚未完成（仍在进行中），无法立即读取响应体；请先调用 waitForResponse() 等待完成，或改用 page.fetch() 主动拉取",
    };
  }
  const rtLower = (meta.resourceType ?? "").toLowerCase();
  const mimeLower = (meta.mimeType ?? "").toLowerCase();
  if (STREAMING_NET_RESOURCE_TYPES.has(rtLower) || STREAMING_NET_MIME_RE.test(mimeLower)) {
    return {
      eligible: false,
      code: "NETWORK_BODY_STREAMING",
      reason: `该请求属于流式/媒体通道（${meta.mimeType || meta.resourceType}），不支持 Network.getResponseBody；请改用页面快照、console/events 或对应 JSON 接口`,
    };
  }
  if (typeof meta.status === "number" && NO_BODY_HTTP_STATUSES.has(meta.status)) {
    return {
      eligible: false,
      code: "NETWORK_BODY_STREAMING",
      reason: `该请求返回 HTTP ${meta.status}（无响应正文）；请检查响应头或改抓包含正文的接口`,
    };
  }
  return { eligible: true };
}

/** Stable identity tuple key for incremental cookie diffing (never contains cookie values). */
export function computeCookieDigestKey(cookie: {
  domain?: string;
  url?: string;
  path?: string;
  name: string;
}): string {
  const host = (cookie.domain || cookie.url || "").trim().toLowerCase();
  const path = cookie.path || "/";
  return `${host}\u0000${path}\u0000${cookie.name}`;
}

/** SHA-256 content digest of a normalized CDP cookie payload (stores zero plaintext values in memory). */
export function computeCookieContentDigest(payload: Record<string, unknown>): string {
  const hash = createHash("sha256");
  hash.update(String(payload.domain ?? ""));
  hash.update("\0");
  hash.update(String(payload.url ?? ""));
  hash.update("\0");
  hash.update(String(payload.path ?? "/"));
  hash.update("\0");
  hash.update(String(payload.name ?? ""));
  hash.update("\0");
  hash.update(String(payload.value ?? ""));
  hash.update("\0");
  hash.update(String(payload.expires ?? ""));
  hash.update("\0");
  hash.update(payload.secure ? "1" : "0");
  hash.update(payload.httpOnly ? "1" : "0");
  hash.update("\0");
  hash.update(String(payload.sameSite ?? ""));
  if (payload.partitionKey && typeof payload.partitionKey === "object") {
    const pk = payload.partitionKey as { topLevelSite?: string; hasCrossSiteAncestor?: boolean };
    hash.update("\0");
    hash.update(String(pk.topLevelSite ?? ""));
    hash.update(pk.hasCrossSiteAncestor ? "1" : "0");
  }
  return hash.digest("hex");
}

interface BoundedSemaphore {
  acquire(maxWaitMs: number, label: string): Promise<() => void>;
  inFlight(): number;
}

function createBoundedSemaphore(maxConcurrent: number): BoundedSemaphore {
  const cap = Math.max(1, Math.floor(maxConcurrent));
  let active = 0;
  const waiters: Array<{ resolve: (release: () => void) => void; reject: (err: Error) => void; timer: NodeJS.Timeout }> = [];

  const makeRelease = (): (() => void) => {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = waiters.shift();
      if (next) {
        clearTimeout(next.timer);
        next.resolve(makeRelease());
        return;
      }
      active = Math.max(0, active - 1);
    };
  };

  return {
    inFlight: () => active,
    acquire(maxWaitMs: number, label: string): Promise<() => void> {
      if (active < cap) {
        active += 1;
        return Promise.resolve(makeRelease());
      }
      const waitBudget = Math.max(50, Math.round(maxWaitMs));
      return new Promise<() => void>((resolve, reject) => {
        const entry = {
          resolve,
          reject,
          timer: setTimeout(() => {
            const idx = waiters.indexOf(entry);
            if (idx >= 0) waiters.splice(idx, 1);
            reject(
              Object.assign(
                new Error(`${label} 并发队列繁忙（等待超过 ${waitBudget}ms），已快速降级释放通道`),
                { code: "CDP_CONCURRENCY_TIMEOUT" },
              ),
            );
          }, waitBudget),
        };
        entry.timer.unref?.();
        waiters.push(entry);
      });
    },
  };
}
const BINARY_DISCOVERY_TTL_MS = 15_000;
const SENSITIVE_QUERY_KEY_RE = /^(?:token|access_token|id_token|refresh_token|auth|authorization|key|api_key|apikey|sig|signature|x-amz-signature|x-amz-credential|x-amz-security-token|code|secret|password|pwd|session|sid|ticket|jwt|cookie)$/i;

/** Strips sensitive query parameters from a URL for safe timeline / snapshot / telemetry display. */
export function sanitizeNetworkUrl(rawUrl: string): string {
  if (!rawUrl) return "";
  try {
    const u = new URL(rawUrl);
    if (!u.search) return u.toString();
    const kept = new URLSearchParams();
    for (const [k, v] of u.searchParams.entries()) {
      kept.append(k, SENSITIVE_QUERY_KEY_RE.test(k) ? "[redacted]" : v);
    }
    u.search = kept.toString();
    return u.toString();
  } catch {
    return rawUrl.split("?")[0] ?? rawUrl;
  }
}

export function clampMaxBodyBytes(maxBytes?: number): number {
  if (typeof maxBytes !== "number" || !Number.isFinite(maxBytes) || maxBytes <= 0) {
    return DEFAULT_MAX_BODY_CHARS;
  }
  return Math.max(1, Math.min(MAX_BODY_CHARS_HARD_CAP, Math.floor(maxBytes)));
}
const BLANK_TRANSITION_MAX_MS = 8_000;
const BLANK_JPEG_BYTES_PER_PIXEL_THRESHOLD = 0.014;
// A 1280×800 stage at 2x sustained 60 Hz in the scrolling fixture. Larger JPEGs starve
// Chromium's compositor. Keep the page at display scale for input and lossless idle PNGs.
const HIDPI_MOTION_PIXELS = 2560 * 1600;
const MAX_SCREENCAST_WIDTH = 3840;
// Allow a viewer to resubscribe during a tab handoff without restarting the encoder.
const SCREENCAST_HANDOFF_MS = 1_500;
const IDLE_SHARP_HIGH_QUALITY_THRESHOLD = 72;
const IDLE_SHARP_PNG_DELAY_MS = 220;
const IDLE_SHARP_JPEG_DELAY_MS = 450;
const IDLE_SHARP_FALLBACK_JPEG_QUALITY = 84;
// Overlap one new event-loop turn with the preceding compositor acknowledgement.
const MAX_WHEEL_IN_FLIGHT = 2;
const IDLE_SHARP_PNG_MAX_DIM = 3200;
const IDLE_SHARP_RETINA_WIDTH_RATIO = 1.5;

/**
 * Pure blank-frame transition gate: detects degenerate pure-white / solid-color JPEG frames
 * emitted by Chromium during navigation or `target="_blank"` popup startup while a prior frame
 * is already visible on screen, preventing multi-second white-screen flashes.
 */
export function shouldSuppressBlankTransitionFrame(input: {
  url: string;
  byteLength: number;
  width: number;
  height: number;
  loading: boolean;
  hadPriorFrame: boolean;
  transitionAgeMs: number;
}): boolean {
  if (!input.hadPriorFrame) return false;
  if (!Number.isFinite(input.transitionAgeMs) || input.transitionAgeMs < 0 || input.transitionAgeMs >= BLANK_TRANSITION_MAX_MS) {
    return false;
  }
  const isAboutBlank = !input.url || input.url === "about:blank";
  if (!input.loading && !isAboutBlank) return false;
  const pixels = Math.max(1, input.width) * Math.max(1, input.height);
  if (pixels < 64 * 64) return false;
  const bpp = input.byteLength / pixels;
  return bpp < BLANK_JPEG_BYTES_PER_PIXEL_THRESHOLD;
}

/** Normalizes an optional caller-supplied stage viewport before opening a Chromium/CEF tab. */
export function normalizeInitialViewport(
  vp?: { width?: number; height?: number; dpr?: number } | null,
): { width: number; height: number; dpr: number } | null {
  if (!vp) return null;
  if (!Number.isFinite(vp.width) || !Number.isFinite(vp.height)) return null;
  const w = Math.round(vp.width!);
  const h = Math.round(vp.height!);
  if (w < 160 || h < 120) return null;
  const dpr = Number.isFinite(vp.dpr) && (vp.dpr ?? 0) > 0 ? Math.min(3, Math.max(1, vp.dpr!)) : 1;
  return {
    width: Math.min(3840, Math.max(320, w)),
    height: Math.min(2160, Math.max(240, h)),
    dpr,
  };
}

/**
 * Resolves the effective deviceScaleFactor used by a CDP session so pool open/attach and
 * subsequent `setViewport()` calls agree from frame #1 (eliminating `dpr: 2 -> 1` zoom-in/shrink snaps).
 */
export function resolveEffectiveViewportDpr(
  requestedDpr: number,
  managedExternally: boolean,
  isSoftwareRenderer: boolean,
  backingScale: 1 | 2 = 1,
): number {
  const safeDpr = Number.isFinite(requestedDpr) && requestedDpr > 0 ? requestedDpr : 1;
  if (managedExternally) {
    return Math.min(3, Math.max(1, Math.round(safeDpr * 2) / 2));
  }
  if (isSoftwareRenderer) {
    return Math.min(1.5, Math.max(1, Math.round(safeDpr * 2) / 2));
  }
  // Emulation alone cannot enlarge a 1x Chromium compositor. Keep unscaled launches at 1x.
  return Math.min(backingScale, Math.max(1, safeDpr));
}

/**
 * Computes the effective CDP `Page.startScreencast` pixel dimensions, capping `maxWidth` to the
 * actual rendered viewport pixel width (`viewportW * viewportDpr`) so Chromium never upscales or
 * needlessly restarts screencast when ABR adjusts widths above native viewport resolution.
 */
export function computeEffectiveScreencastTarget(input: {
  maxWidth: number;
  viewportW: number;
  viewportH: number;
  viewportDpr?: number;
  backingScale?: 1 | 2;
}): { width: number; height: number } {
  const safeVpW = Number.isFinite(input.viewportW) && input.viewportW > 0 ? input.viewportW : VIEWPORT_W;
  const safeVpH = Number.isFinite(input.viewportH) && input.viewportH > 0 ? input.viewportH : VIEWPORT_H;
  const safeDpr = Number.isFinite(input.viewportDpr) && (input.viewportDpr ?? 0) > 0 ? input.viewportDpr! : 1;
  const safeMaxW = Number.isFinite(input.maxWidth) && input.maxWidth > 0 ? input.maxWidth : safeVpW;
  const motionScale = input.backingScale === 2 ? Math.sqrt(HIDPI_MOTION_PIXELS / (safeVpW * safeVpH)) : safeDpr;
  const pixelW = Math.round(safeVpW * Math.max(1, Math.min(safeDpr, motionScale)));
  const width = Math.max(320, Math.min(MAX_SCREENCAST_WIDTH, pixelW, Math.round(safeMaxW)));
  const height = Math.max(240, Math.round((width * safeVpH) / Math.max(1, safeVpW)));
  return { width, height };
}

/**
 * Drops transient Chromium `Page.screencastFrame` backing-surface echo frames emitted during or
 * immediately after ANY `Page.captureScreenshot` (`browser_act(screenshot)`, `visual_tags`,
 * `captureThumbnail`, or `scheduleIdleSharpFrame`), preventing PiP aspect-ratio/scale flicker.
 */
export function shouldFilterTransientScreenshotScreencastFrame(input: {
  meta?: { deviceWidth?: number; deviceHeight?: number };
  viewportW: number;
  viewportH: number;
  viewportDpr?: number;
  backingScale?: number;
  hasSharpenedJpeg: boolean;
  screenshotActiveCount: number;
  msSinceLastScreenshot: number;
  lastCastMatchedViewport: boolean;
  managedExternally: boolean;
  isLoading: boolean;
}): boolean {
  if (input.managedExternally || input.isLoading || !input.lastCastMatchedViewport) return false;
  const recentOrActive =
    input.hasSharpenedJpeg || input.screenshotActiveCount > 0 || input.msSinceLastScreenshot <= 1500;
  if (!recentOrActive) return false;
  const dw = input.meta?.deviceWidth;
  const dh = input.meta?.deviceHeight;
  if (typeof dw !== "number" || typeof dh !== "number" || dw <= 0 || dh <= 0) return false;
  const dpr = input.viewportDpr ?? 1;
  const backing = input.backingScale ?? 2;
  const scale = backing > 0 ? dpr / backing : 1;
  return (
    scale > 0 &&
    scale < 1 &&
    dw === Math.round(input.viewportW * scale) &&
    dh === Math.round(input.viewportH * scale) &&
    dw < input.viewportW &&
    dh < input.viewportH
  );
}

/** Relative aspect-ratio mismatch (`> 15%`) treated as a transient screenshot backing echo (e.g. `fullPage` capture). */
export const BACKING_ECHO_ASPECT_MISMATCH_THRESHOLD = 0.15;
/** Viewport resize deadband (CSS px) to ignore scrollbar/border/DPR rounding jitter. */
export const VIEWPORT_RESIZE_HYSTERESIS_PX = 4;

/**
 * Structural backing-surface screencast echo filter used by `CdpSession.isScreenshotSurface()`.
 *
 * Uses structural causality (`screenshotActiveCount > 0`, `awaitingPostScreenshotViewportFrame`,
 * or `hasSharpenedJpeg`) instead of magic time windows, handles immediate post-`setViewport()`
 * `captureOnce(true)` echoes (`hasExplicitViewport` before `lastCastMatchedViewport` flips true),
 * protects during `isLoading`, tolerates ±1px floor/round/ceil backing-pixel rounding, and also
 * filters 2× upscaled backing echoes and extreme aspect-ratio `fullPage` screenshot echoes.
 */
export function shouldFilterBackingSurfaceEchoFrame(input: {
  meta?: { deviceWidth?: number; deviceHeight?: number };
  viewportW: number;
  viewportH: number;
  viewportDpr?: number;
  backingScale?: number;
  hasSharpenedJpeg: boolean;
  screenshotActiveCount: number;
  awaitingPostScreenshotViewportFrame: boolean;
  lastCastMatchedViewport: boolean;
  castSeenForCurrentViewport?: boolean;
  hasExplicitViewport: boolean;
  managedExternally: boolean;
  isLoading: boolean;
}): boolean {
  if (input.managedExternally) return false;
  const viewportProven =
    input.lastCastMatchedViewport ||
    (input.hasExplicitViewport && !input.castSeenForCurrentViewport);
  if (!viewportProven) return false;
  const inScreenshotEchoCycle =
    input.hasSharpenedJpeg ||
    input.screenshotActiveCount > 0 ||
    input.awaitingPostScreenshotViewportFrame;
  if (!inScreenshotEchoCycle) return false;
  const dw = input.meta?.deviceWidth;
  const dh = input.meta?.deviceHeight;
  if (typeof dw !== "number" || typeof dh !== "number" || dw <= 0 || dh <= 0) return false;
  if (dw === input.viewportW && dh === input.viewportH) return false;

  const dpr = input.viewportDpr ?? 1;
  const backing = input.backingScale ?? 2;

  // 1. Sub-scale backing-surface echo (`dpr / backing < 1`, e.g. 1/4-size or 0.75x echo).
  const scale = backing > 0 ? dpr / backing : 1;
  if (scale > 0 && scale < 1) {
    const expectedW = input.viewportW * scale;
    const expectedH = input.viewportH * scale;
    const matchesWidth = dw === Math.floor(expectedW) || dw === Math.ceil(expectedW);
    const matchesHeight = dh === Math.floor(expectedH) || dh === Math.ceil(expectedH);
    if (dw < input.viewportW && dh < input.viewportH && matchesWidth && matchesHeight) {
      return true;
    }
  }

  // 2. Upscaled physical backing echo (e.g. 2x Retina clip / backing-scale echo during screenshot).
  if (backing > 1 && dw > input.viewportW && dh > input.viewportH) {
    const upScale = dpr > 0 && dpr < backing ? backing / dpr : backing;
    const upW = input.viewportW * upScale;
    const upH = input.viewportH * upScale;
    const matchesUpW = dw === Math.floor(upW) || dw === Math.ceil(upW);
    const matchesUpH = dh === Math.floor(upH) || dh === Math.ceil(upH);
    if (matchesUpW && matchesUpH) {
      return true;
    }
  }

  // 3. Extreme aspect-ratio mismatch echo during active/post screenshot cycle (e.g. fullPage capture).
  if (input.viewportW > 0 && input.viewportH > 0) {
    const viewportRatio = input.viewportW / input.viewportH;
    const frameRatio = dw / dh;
    const aspectDiff = Math.abs(frameRatio - viewportRatio) / viewportRatio;
    if (aspectDiff > BACKING_ECHO_ASPECT_MISMATCH_THRESHOLD) {
      return true;
    }
  }

  return false;
}

interface CachedBinaryDiscovery {
  key: string;
  expiresAt: number;
  cefEndpoint: RunningCefEndpoint | null;
  fullCodecSystemBin: string | null;
  fallbackChromiumBin: string | null;
}

let binaryDiscoveryCache: CachedBinaryDiscovery | null = null;

/** Invalidates the short-lived Chromium/CEF binary discovery cache (e.g. on launch failure or tests). */
export function clearBinaryDiscoveryCache(): void {
  binaryDiscoveryCache = null;
}

export interface CdpKeyDef {
  key: string;
  code: string;
  windowsVirtualKeyCode: number;
  text?: string;
}

/** Interval between `autoRepeat: true` keyDown ticks during sustained `holdKeys()` (20 Hz matches OS repeat & WebGL game loops). */
export const KEY_HOLD_REPEAT_INTERVAL_MS = 50;
/** Minimum sustained key hold duration in milliseconds (one 60 Hz animation frame). */
export const MIN_KEY_HOLD_MS = 16;
/** Maximum sustained key/mouse hold duration in milliseconds to prevent runaway stuck inputs. */
export const MAX_KEY_HOLD_MS = 15_000;
/** Maximum simultaneous chords in one `holdKeys()` call (standard 6-key rollover). */
const MAX_CONCURRENT_HOLD_KEYS = 6;
/** Short timeout for best-effort interactive surface focus before keyboard dispatch. */
const INTERACTIVE_FOCUS_TIMEOUT_MS = 1_500;
/** Drag interpolation step and duration bounds. */
const MIN_DRAG_STEPS = 2;
const MAX_DRAG_STEPS = 60;
const MAX_DRAG_DURATION_MS = 10_000;
const MIN_DRAG_STEP_DELAY_MS = 4;

const SPECIAL_KEYS: Record<string, CdpKeyDef> = {
  enter: { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" },
  return: { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" },
  tab: { key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 },
  escape: { key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 },
  esc: { key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 },
  backspace: { key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 },
  delete: { key: "Delete", code: "Delete", windowsVirtualKeyCode: 46 },
  space: { key: " ", code: "Space", windowsVirtualKeyCode: 32, text: " " },
  " ": { key: " ", code: "Space", windowsVirtualKeyCode: 32, text: " " },
  arrowup: { key: "ArrowUp", code: "ArrowUp", windowsVirtualKeyCode: 38 },
  up: { key: "ArrowUp", code: "ArrowUp", windowsVirtualKeyCode: 38 },
  arrowdown: { key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40 },
  down: { key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40 },
  arrowleft: { key: "ArrowLeft", code: "ArrowLeft", windowsVirtualKeyCode: 37 },
  left: { key: "ArrowLeft", code: "ArrowLeft", windowsVirtualKeyCode: 37 },
  arrowright: { key: "ArrowRight", code: "ArrowRight", windowsVirtualKeyCode: 39 },
  right: { key: "ArrowRight", code: "ArrowRight", windowsVirtualKeyCode: 39 },
  home: { key: "Home", code: "Home", windowsVirtualKeyCode: 36 },
  end: { key: "End", code: "End", windowsVirtualKeyCode: 35 },
  pageup: { key: "PageUp", code: "PageUp", windowsVirtualKeyCode: 33 },
  pagedown: { key: "PageDown", code: "PageDown", windowsVirtualKeyCode: 34 },
  insert: { key: "Insert", code: "Insert", windowsVirtualKeyCode: 45 },
  shift: { key: "Shift", code: "ShiftLeft", windowsVirtualKeyCode: 16 },
  shiftleft: { key: "Shift", code: "ShiftLeft", windowsVirtualKeyCode: 16 },
  shiftright: { key: "Shift", code: "ShiftRight", windowsVirtualKeyCode: 16 },
  control: { key: "Control", code: "ControlLeft", windowsVirtualKeyCode: 17 },
  ctrl: { key: "Control", code: "ControlLeft", windowsVirtualKeyCode: 17 },
  controlleft: { key: "Control", code: "ControlLeft", windowsVirtualKeyCode: 17 },
  controlright: { key: "Control", code: "ControlRight", windowsVirtualKeyCode: 17 },
  alt: { key: "Alt", code: "AltLeft", windowsVirtualKeyCode: 18 },
  option: { key: "Alt", code: "AltLeft", windowsVirtualKeyCode: 18 },
  altleft: { key: "Alt", code: "AltLeft", windowsVirtualKeyCode: 18 },
  altright: { key: "Alt", code: "AltRight", windowsVirtualKeyCode: 18 },
  meta: { key: "Meta", code: "MetaLeft", windowsVirtualKeyCode: 91 },
  cmd: { key: "Meta", code: "MetaLeft", windowsVirtualKeyCode: 91 },
  command: { key: "Meta", code: "MetaLeft", windowsVirtualKeyCode: 91 },
  super: { key: "Meta", code: "MetaLeft", windowsVirtualKeyCode: 91 },
  metaleft: { key: "Meta", code: "MetaLeft", windowsVirtualKeyCode: 91 },
  metaright: { key: "Meta", code: "MetaRight", windowsVirtualKeyCode: 92 },
  capslock: { key: "CapsLock", code: "CapsLock", windowsVirtualKeyCode: 20 },
  numlock: { key: "NumLock", code: "NumLock", windowsVirtualKeyCode: 144 },
};

for (let i = 1; i <= 12; i += 1) {
  SPECIAL_KEYS[`f${i}`] = { key: `F${i}`, code: `F${i}`, windowsVirtualKeyCode: 111 + i };
}

function resolveMacEditCommands(key: string, modifiers: number, platform: NodeJS.Platform): string[] | undefined {
  if (platform !== "darwin") return undefined;
  const low = key.toLowerCase();
  if (modifiers === 4) {
    if (low === "a") return ["selectAll"];
    if (low === "c") return ["copy"];
    if (low === "x") return ["cut"];
    if (low === "v") return ["paste"];
    if (low === "z") return ["undo"];
  } else if (modifiers === 12 && low === "z") {
    return ["redo"];
  }
  return undefined;
}

/**
 * Resolves a Playwright-style key or chord (e.g. `"Enter"`, `"ControlOrMeta+a"`, `"Shift+Tab"`)
 * into real CDP `Input.dispatchKeyEvent` fields (`key`, `code`, `windowsVirtualKeyCode`, `modifiers`, `text`, `commands`).
 */
export function parseCdpKeyChord(
  rawChord: string,
  extraModifiers: string[] = [],
  platform = process.platform,
): { def: CdpKeyDef; modifiers: number; commands?: string[] } {
  const parts = rawChord
    .split("+")
    .map((p) => p.trim())
    .filter(Boolean);
  let modMask = 0;
  const applyMod = (m: string): boolean => {
    const low = m.toLowerCase();
    if (low === "alt" || low === "option") {
      modMask |= 1;
      return true;
    }
    if (low === "ctrl" || low === "control") {
      modMask |= 2;
      return true;
    }
    if (low === "meta" || low === "cmd" || low === "command" || low === "super") {
      modMask |= 4;
      return true;
    }
    if (low === "controlormeta") {
      modMask |= platform === "darwin" ? 4 : 2;
      return true;
    }
    if (low === "shift") {
      modMask |= 8;
      return true;
    }
    return false;
  };
  for (const m of extraModifiers) applyMod(m);

  let mainKey = rawChord === " " ? " " : parts[parts.length - 1] ?? rawChord;
  if (parts.length > 1) {
    for (let i = 0; i < parts.length - 1; i += 1) {
      applyMod(parts[i]!);
    }
    mainKey = parts[parts.length - 1]!;
  }

  const low = mainKey.toLowerCase();
  if (low === "controlormeta") {
    return {
      def: platform === "darwin" ? SPECIAL_KEYS.meta! : SPECIAL_KEYS.control!,
      modifiers: modMask,
    };
  }
  const special = SPECIAL_KEYS[low];
  if (special) return { def: special, modifiers: modMask };

  const keyCodeMatch = /^Key([A-Z])$/.exec(mainKey);
  if (keyCodeMatch) {
    const upper = keyCodeMatch[1]!;
    const ch = (modMask & 8) !== 0 ? upper : upper.toLowerCase();
    const commands = resolveMacEditCommands(ch, modMask, platform);
    return {
      def: {
        key: ch,
        code: mainKey,
        windowsVirtualKeyCode: upper.charCodeAt(0),
        ...(modMask === 0 || modMask === 8 ? { text: ch } : {}),
      },
      modifiers: modMask,
      ...(commands ? { commands } : {}),
    };
  }

  const digitCodeMatch = /^Digit([0-9])$/.exec(mainKey);
  if (digitCodeMatch) {
    const ch = digitCodeMatch[1]!;
    return {
      def: {
        key: ch,
        code: mainKey,
        windowsVirtualKeyCode: ch.charCodeAt(0),
        ...(modMask === 0 || modMask === 8 ? { text: ch } : {}),
      },
      modifiers: modMask,
    };
  }

  if (mainKey.length === 1) {
    const ch = mainKey;
    const upper = ch.toUpperCase();
    const isLetter = /^[A-Z]$/.test(upper);
    const isDigit = /^[0-9]$/.test(ch);
    const vk = isLetter || isDigit ? upper.charCodeAt(0) : ch.charCodeAt(0);
    const code = isLetter ? `Key${upper}` : isDigit ? `Digit${ch}` : "";
    const commands = resolveMacEditCommands(ch, modMask, platform);
    return {
      def: {
        key: ch,
        code,
        windowsVirtualKeyCode: vk,
        ...(modMask === 0 || modMask === 8 ? { text: ch } : {}),
      },
      modifiers: modMask,
      ...(commands ? { commands } : {}),
    };
  }

  return {
    def: { key: mainKey, code: mainKey, windowsVirtualKeyCode: 0 },
    modifiers: modMask,
  };
}

/**
 * In-page expression evaluating whether the currently focused element (piercing Shadow DOM and
 * same-origin iframes) accepts text input. Used to choose `keyDown`+`text` (editable) vs
 * `rawKeyDown` without `text`/`unmodifiedText` (non-editable `<canvas>`, `<div>`, `<body>`,
 * `<button>`, etc.) so macOS AppKit never invokes `NSBeep()` on unhandled text-insertion events.
 */
export const SHADOW_PIERCING_IS_EDITABLE_FOCUS_JS = `function(rootDoc) {
  try {
    var doc = rootDoc || document;
    var el = doc.activeElement;
    var guard = 0;
    while (el && guard++ < 16) {
      if (el.shadowRoot && el.shadowRoot.activeElement) {
        el = el.shadowRoot.activeElement;
        continue;
      }
      if (el.tagName === 'IFRAME') {
        try {
          var subDoc = el.contentDocument;
          if (subDoc && subDoc.activeElement && subDoc.activeElement !== el) {
            doc = subDoc;
            el = subDoc.activeElement;
            continue;
          }
        } catch (_) {
          break;
        }
      }
      break;
    }
    if (doc && doc.designMode === 'on') return true;
    if (!el || el === doc.body || el === doc.documentElement) return false;
    if (el.isContentEditable) return true;
    var tag = (el.tagName || '').toUpperCase();
    if (tag === 'TEXTAREA') return !el.readOnly && !el.disabled;
    if (tag === 'INPUT') {
      if (el.readOnly || el.disabled) return false;
      var t = (el.getAttribute('type') || 'text').toLowerCase();
      return !(t === 'button' || t === 'checkbox' || t === 'radio' || t === 'submit' ||
               t === 'reset' || t === 'image' || t === 'file' || t === 'range' ||
               t === 'color' || t === 'hidden');
    }
    var role = (el.getAttribute && (el.getAttribute('role') || '')).toLowerCase();
    return role === 'textbox' || role === 'searchbox' || role === 'combobox';
  } catch (_) {
    return false;
  }
}`;

/**
 * Constructs a CDP `Input.dispatchKeyEvent` down payload.
 * On editable targets (`<input>`, `<textarea>`, `contenteditable`, ARIA textbox), preserves
 * `type: "keyDown"` with `text`/`unmodifiedText` so characters are inserted normally.
 * On non-editable targets (`<canvas>`, `<div>`, `<body>`, `<button>`), emits `type: "rawKeyDown"`
 * WITHOUT `text`/`unmodifiedText` so games/shortcuts receive full DOM `keydown`+`repeat` events
 * while macOS AppKit never triggers `NSBeep()` (`systemsoundserverd actionID 4096`).
 */
export function buildCdpKeyDownPayload(input: {
  def: CdpKeyDef;
  modifiers: number;
  commands?: string[];
  isEditableFocus: boolean;
  isAutoRepeat?: boolean;
}): Record<string, unknown> {
  const { def, modifiers, commands, isEditableFocus, isAutoRepeat } = input;
  const emitText = Boolean(def.text && isEditableFocus);
  return {
    type: emitText ? "keyDown" : "rawKeyDown",
    key: def.key,
    code: def.code,
    modifiers,
    windowsVirtualKeyCode: def.windowsVirtualKeyCode,
    nativeVirtualKeyCode: def.windowsVirtualKeyCode,
    ...(isAutoRepeat ? { autoRepeat: true } : {}),
    ...(emitText ? { text: def.text, unmodifiedText: def.text } : {}),
    ...(!isAutoRepeat && commands?.length ? { commands } : {}),
  };
}

function findBinaryInEnvPath(names: string[], env: NodeJS.ProcessEnv, delimiter: string): string | null {
  const rawPath = env.PATH || env.Path || "";
  if (!rawPath) return null;
  for (const dir of rawPath.split(delimiter).filter(Boolean)) {
    for (const name of names) {
      const candidate = join(dir, name);
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}

/**
 * Locates a full-codec system Chromium browser (Google Chrome, Microsoft Edge, Brave Browser, Arc)
 * that ships with proprietary H.264 / HEVC / AAC codecs. Respects an existing
 * `HERDR_POCKET_CHROME_BIN` override and strictly skips codec-less `chrome-headless-shell`.
 */
export async function findFullCodecChromiumBinary(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string | null> {
  const chromeOverride = brandEnv("CHROME_BIN", env);
  if (chromeOverride && existsSync(chromeOverride)) return chromeOverride;
  const home = env.HOME || homedir();

  if (platform === "darwin") {
    const candidates = [
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
      "/Applications/Arc.app/Contents/MacOS/Arc",
      "/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary",
      join(home, "Applications", "Google Chrome.app", "Contents", "MacOS", "Google Chrome"),
      join(home, "Applications", "Microsoft Edge.app", "Contents", "MacOS", "Microsoft Edge"),
      join(home, "Applications", "Brave Browser.app", "Contents", "MacOS", "Brave Browser"),
      join(home, "Applications", "Arc.app", "Contents", "MacOS", "Arc"),
      join(home, "Applications", "Google Chrome Canary.app", "Contents", "MacOS", "Google Chrome Canary"),
    ];
    for (const c of candidates) {
      if (existsSync(c) && !/headless[_-]?shell/i.test(c)) return c;
    }
    return null;
  }

  if (platform === "win32") {
    const pf = env.ProgramFiles || "C:\\Program Files";
    const pf86 = env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
    const local = env.LOCALAPPDATA || join(home, "AppData", "Local");
    const candidates = [
      join(pf, "Google", "Chrome", "Application", "chrome.exe"),
      join(pf86, "Google", "Chrome", "Application", "chrome.exe"),
      join(local, "Google", "Chrome", "Application", "chrome.exe"),
      join(pf86, "Microsoft", "Edge", "Application", "msedge.exe"),
      join(pf, "Microsoft", "Edge", "Application", "msedge.exe"),
      join(local, "Microsoft", "Edge", "Application", "msedge.exe"),
      join(pf, "BraveSoftware", "Brave-Browser", "Application", "brave.exe"),
      join(pf86, "BraveSoftware", "Brave-Browser", "Application", "brave.exe"),
      join(local, "BraveSoftware", "Brave-Browser", "Application", "brave.exe"),
    ];
    for (const c of candidates) {
      if (existsSync(c) && !/headless[_-]?shell/i.test(c)) return c;
    }
    const fromPath = findBinaryInEnvPath(["chrome.exe", "msedge.exe", "brave.exe"], env, ";");
    if (fromPath && !/headless[_-]?shell/i.test(fromPath) && classifyBrowserMediaCapabilities(fromPath).proprietaryCodecs) {
      return fromPath;
    }
    return null;
  }

  const linuxNames = [
    "google-chrome-stable",
    "google-chrome",
    "microsoft-edge-stable",
    "microsoft-edge",
    "brave-browser",
  ];
  const fromPath = findBinaryInEnvPath(linuxNames, env, ":");
  if (fromPath && !/headless[_-]?shell/i.test(fromPath) && classifyBrowserMediaCapabilities(fromPath).proprietaryCodecs) {
    return fromPath;
  }
  if (env === process.env) {
    const bins = await findPrograms(linuxNames);
    for (const name of linuxNames) {
      const p = bins.get(name);
      if (p && !/headless[_-]?shell/i.test(p) && classifyBrowserMediaCapabilities(p).proprietaryCodecs) {
        return p;
      }
    }
  }
  for (const p of [
    "/usr/bin/google-chrome-stable",
    "/usr/bin/google-chrome",
    "/usr/bin/microsoft-edge-stable",
    "/usr/bin/microsoft-edge",
    "/usr/bin/brave-browser",
    "/opt/google/chrome/google-chrome",
    "/opt/microsoft/msedge/msedge",
    "/opt/brave.com/brave/brave-browser",
  ]) {
    if (existsSync(p) && !/headless[_-]?shell/i.test(p)) return p;
  }
  return null;
}

function matchUrlFilter(url: string, pattern?: string): boolean {
  if (!pattern || !pattern.trim()) return true;
  const p = pattern.trim();
  if (p.startsWith("/") && p.lastIndexOf("/") > 0) {
    const last = p.lastIndexOf("/");
    try {
      const re = new RegExp(p.slice(1, last), p.slice(last + 1) || "i");
      return re.test(url);
    } catch {
      // fall through
    }
  }
  if (p.includes("*")) {
    const escaped = p.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
    try {
      return new RegExp(escaped, "i").test(url);
    } catch {
      // fall through
    }
  }
  return url.toLowerCase().includes(p.toLowerCase());
}

function normalizeHeaders(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === "string") out[k] = v;
    else if (v != null) out[k] = String(v);
  }
  return Object.keys(out).length ? out : undefined;
}

interface CdpPending {
  resolve: (v: any) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
}

export interface CdpDialogState {
  type: string;
  message: string;
  defaultPrompt?: string;
  url?: string;
}

/** One observed page-side event, kept in a small ring buffer for `page.events()` / `browser console`. */
export interface CdpPageEvent {
  seq: number;
  at: number;
  kind: "console" | "pageerror" | "dialog" | "popup";
  level?: string;
  text: string;
  url?: string;
}

const PAGE_EVENT_LIMIT = 300;

/** Formats a `Runtime.consoleAPICalled` argument list without evaluating anything in the page. */
export function formatConsoleArgs(args: unknown): string {
  if (!Array.isArray(args)) return "";
  return args
    .map((a) => {
      const r = (a ?? {}) as { type?: string; value?: unknown; description?: string; unserializableValue?: string };
      if (r.value !== undefined) return typeof r.value === "string" ? r.value : JSON.stringify(r.value);
      return r.unserializableValue ?? r.description ?? r.type ?? "";
    })
    .join(" ")
    .slice(0, 2000);
}

function approxBase64ByteLen(b64: string): number {
  const pad = b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((b64.length * 3) / 4) - pad);
}

type ScreencastMetadata = { deviceWidth?: number; deviceHeight?: number; timestamp?: number };

interface ViewerAudioLease {
  session: CdpSession;
  portalId: string;
  current: () => boolean;
  revoke: () => void;
}

export class CdpSession {
  portalId: string;
  readonly targetId: string;
  readonly browserContextId?: string;
  private readonly isSoftwareRenderer: boolean;
  private managedExternally = false;
  private viewerAudioWs: WebSocket | null = null;

  hasViewerAudioConnection(): boolean {
    return this.ws?.readyState === WebSocket.OPEN && this.viewerAudioWs === this.ws && !this.managedExternally;
  }

  private externalResizeHandler: ((width: number, height: number, dpr: number) => Promise<void>) | null = null;
  private windowBoundsHandler: ((width: number, height: number) => Promise<void>) | null = null;
  private ws: WebSocket | null = null;
  private nextId = 1;
  private pending = new Map<number, CdpPending>();
  private seq = 0;
  private latestFrame: PortalFramePayload | null = null;
  private listeners = new Set<(frame: PortalFramePayload) => void>();
  private loadResolvers = new Set<() => void>();
  private domContentResolvers = new Set<() => void>();
  private loadErrorWaiters = new Set<(err: Error) => void>();
  private postLoadTimer: NodeJS.Timeout | null = null;
  private captureInflight: Promise<PortalFramePayload | null> | null = null;
  private captureInflightMeta: {
    promise: Promise<PortalFramePayload | null>;
    quality: number;
    format: "jpeg" | "png";
    configGen: number;
    listenerGen: number;
    hadListeners: boolean;
    seq: number;
  } | null = null;
  private screencastConfigGen = 0;
  private listenerSessionGen = 0;
  private screenshotInflight = new Map<string, Promise<string>>();
  private screenshotActiveCount = 0;
  private awaitingPostScreenshotViewportFrame = false;
  private lastScreenshotAt = 0;
  private captureQueue: Promise<void> = Promise.resolve();
  private activeCapture: Promise<void> | null = null;
  private mainFrameId: string | null = null;
  docGeneration = 1;
  private domContentLoadedGen = 0;
  private loadEventGen = 0;
  private inflightRequests = new Map<string, { url: string; resourceType?: string; startedAt: number }>();
  private inflightChangeListeners = new Set<() => void>();
  private authBlackout = false;
  private screencastMaxW = MAX_SCREENCAST_WIDTH;
  private screencastQuality = 68;
  private idleScreencast?: { maxWidth: number; quality: number };
  private screencastActive = false;
  private activeScreencastW = 0;
  private activeScreencastH = 0;
  private activeScreencastQ = 0;
  private settleSharpDelayMs = 0;
  private screencastStopTimer: NodeJS.Timeout | null = null;
  private settleSharpTimer: NodeJS.Timeout | null = null;
  private sharpenedJpeg?: string;
  private lastCastMatchedViewport = false;
  private castSeenForCurrentViewport = false;
  private lastCastTime?: { source: number; received: number };
  private readonly backingScale: 1 | 2;
  private hasExplicitViewport = false;
  private moveInFlight = false;
  private pendingMove: { x: number; y: number; button: string } | null = null;
  private lastMousePos: { x: number; y: number } | null = null;
  private readonly heldKeys = new Map<string, { chord: string; modifiers: string[] }>();
  /** Cached editability of the active element from the latest `ensureInteractiveFocus()` check (avoids per-repeat CDP round-trips). */
  private lastFocusEditable = false;
  private readonly heldMouseButtons = new Map<"left" | "right" | "middle", { x: number; y: number }>();
  private readonly humanInputLane: HumanInputLane;
  private readonly idleCtrl: CdpSessionIdleController;
  private viewportResizeInFlight = false;
  private viewportResizeGen = 0;
  private committedViewport: { width: number; height: number } | null = null;
  private wheelInFlight = 0;
  private wheelFlush: NodeJS.Immediate | null = null;
  private pendingWheel: { x: number; y: number; deltaX: number; deltaY: number } | null = null;
  private networkSeq = 0;
  private docWatermarkSeq = 0;
  private networkEntries: BrowserNetworkEntry[] = [];
  private networkById = new Map<string, BrowserNetworkEntry>();
  private evictedNetworkIds = new Set<string>();
  private readonly evalSemaphore = createBoundedSemaphore(CDP_EVAL_MAX_CONCURRENT);
  private readonly netBodySemaphore = createBoundedSemaphore(CDP_NET_BODY_MAX_CONCURRENT);
  private evalActiveCount = 0;
  private screencastPausedForEvalRelief = false;
  private readonly localCookieDigestMap = new Map<string, string>();
  private networkWatchers = new Set<{
    onEntry: (entry: BrowserNetworkEntry) => void;
    onClose: (err: Error) => void;
  }>();
  private networkChangeListeners = new Set<() => void>();
  private activeDialog: CdpDialogState | null = null;
  private cursorOverlay: BrowserCursorOverlay | null = null;
  private pageEvents: CdpPageEvent[] = [];
  private pageEventSeq = 0;
  private eventTaps = new Set<(method: string, params: any) => void>();
  private isLoading = false;
  private transitionStartedAt = 0;
  private priorFramePresent = false;
  suppressedBlankFrames = 0;
  viewportW = VIEWPORT_W;
  viewportH = VIEWPORT_H;
  viewportDpr = 1;
  url: string;
  title: string;
  canGoBack = false;
  canGoForward = false;
  closed = false;

  constructor(
    portalId: string,
    targetId: string,
    url: string,
    browserContextId?: string,
    isSoftwareRenderer = false,
    initialViewport?: { width?: number; height?: number; dpr?: number } | null,
    backingScale: 1 | 2 = 1,
  ) {
    this.backingScale = backingScale;
    this.portalId = portalId;
    this.targetId = targetId;
    this.url = url;
    this.title = url;
    this.browserContextId = browserContextId;
    this.isSoftwareRenderer = isSoftwareRenderer;
    this.humanInputLane = new HumanInputLane({ onPreemptPendingMove: () => { this.pendingMove = null; } });
    this.idleCtrl = new CdpSessionIdleController({ autoFreeze: false, setLifecycleState: (state) => this.cdp("Page.setWebLifecycleState", { state }) });
    const norm = normalizeInitialViewport(initialViewport);
    if (norm) this.applyViewport(norm.width, norm.height, norm.dpr);
    this.committedViewport = { width: this.viewportW, height: this.viewportH };
  }

  markHumanInputViewportSynced(): void { this.humanInputLane.markViewportSynced(); }
  getHumanInputStats(): HumanInputLaneStats { return this.humanInputLane.getStats(); }
  getIdleStats() { return { viewers: this.idleCtrl.viewerCount, activeCommands: this.idleCtrl.activeCommandCount, frozen: this.idleCtrl.isFrozen() }; }
  setIdleActivityListener(listener: (() => void) | undefined): void { this.idleCtrl.setActivityListener(listener); }
  armIdleIfUnused(): void { this.idleCtrl.armIfIdle(); }
  beginAiCommand(): () => void { return this.idleCtrl.beginCommand("ai.command"); }
  getCommittedViewport(): { width: number; height: number } | null { return this.committedViewport ? { ...this.committedViewport } : null; }

  private applyViewport(width: number, height: number, dpr: number): void {
    // CDP input and portal metadata use CSS pixels. Only the stream is sized in physical pixels.
    this.sharpenedJpeg = undefined;
    this.awaitingPostScreenshotViewportFrame = false;
    this.lastScreenshotAt = 0;
    this.lastCastMatchedViewport = false;
    this.castSeenForCurrentViewport = false;
    this.viewportW = width;
    this.viewportH = height;
    this.viewportDpr = dpr;
    this.hasExplicitViewport = true;
    if (!this.viewportResizeInFlight) this.committedViewport = { width, height };
  }

  /** Marks the start of a navigation or popup transition so pure-white initial frames do not blank the stage. */
  markTransitionStart(hadPriorFrame = false): void {
    this.sharpenedJpeg = undefined;
    this.awaitingPostScreenshotViewportFrame = false;
    this.lastScreenshotAt = 0;
    this.isLoading = true;
    this.transitionStartedAt = Date.now();
    if (hadPriorFrame || this.latestFrame) {
      this.priorFramePresent = true;
    }
  }

  private dropBlankFrame(byteLength: number, now: number): boolean {
    if (
      this.transitionStartedAt > 0 &&
      shouldSuppressBlankTransitionFrame({
        url: this.url,
        byteLength,
        width: this.viewportW,
        height: this.viewportH,
        loading: this.isLoading,
        hadPriorFrame: this.priorFramePresent || Boolean(this.latestFrame),
        transitionAgeMs: now - this.transitionStartedAt,
      })
    ) {
      this.suppressedBlankFrames += 1;
      return true;
    }
    // Keep the blank-frame gate armed while navigation is still loading (or on about:blank) so a
    // pre-commit painted frame of the previous page cannot disarm suppression before the new
    // document commits its initial white frame. Still disarm once loading finishes or the safety
    // valve expires.
    const transitionTimedOut =
      this.transitionStartedAt > 0 && now - this.transitionStartedAt >= BLANK_TRANSITION_MAX_MS;
    const isAboutBlank = !this.url || this.url === "about:blank";
    if ((!this.isLoading && !isAboutBlank) || transitionTimedOut) {
      this.transitionStartedAt = 0;
    }
    this.priorFramePresent = true;
    return false;
  }

  // Parallel JPEG encodes can complete in reverse capture order. Chromium supplies
  // wall time, so accept a local clock rollback and never pin the watermark to a
  // future timestamp. Missing/equal times retain arrival order.
  private isLateScreencast(source: unknown, now: number): boolean {
    if (typeof source !== "number" || !(source > 0) || Math.floor(source * 1000) > now) return false;
    const last = this.lastCastTime;
    if (last && source < last.source && now >= last.received) return true;
    this.lastCastTime = { source, received: now };
    return false;
  }

  private syncExternalFrameViewport(meta: unknown): void {
    const m = (meta ?? {}) as { deviceWidth?: unknown; deviceHeight?: unknown };
    const fw = Number(m.deviceWidth);
    const fh = Number(m.deviceHeight);
    if (Number.isFinite(fw) && fw > 0 && Number.isFinite(fh) && fh > 0) {
      this.viewportW = fw;
      this.viewportH = fh;
      this.committedViewport = { width: fw, height: fh };
    }
  }

  onFrame(cb: (frame: PortalFramePayload) => void): () => void {
    const wasEmpty = this.listeners.size === 0;
    this.listeners.add(cb);
    this.idleCtrl.onViewerCountChanged(this.listeners.size);
    if (wasEmpty) this.listenerSessionGen += 1;
    if (this.screencastStopTimer) {
      clearTimeout(this.screencastStopTimer);
      this.screencastStopTimer = null;
    }
    if (!this.screencastActive && !this.closed && this.ws) {
      void this.startScreencastNow();
    }
    if (this.latestFrame) cb(this.latestFrame);
    return () => {
      this.listeners.delete(cb);
      this.idleCtrl.onViewerCountChanged(this.listeners.size);
      if (this.listeners.size === 0) {
        this.listenerSessionGen += 1;
        if (!this.closed) {
          this.scheduleScreencastStop();
        }
      }
    };
  }

  /** Immediately stops screencast when no active frame listeners remain (e.g. on tab switch). */
  pauseScreencastIfIdle(): void {
    if (this.screencastStopTimer) {
      clearTimeout(this.screencastStopTimer);
      this.screencastStopTimer = null;
    }
    if (this.listeners.size > 0 || this.closed || !this.screencastActive) return;
    this.screencastActive = false;
    void this.cdp("Page.stopScreencast", {}).catch(() => {});
  }

  private scheduleScreencastStop(): void {
    if (this.settleSharpTimer) {
      clearTimeout(this.settleSharpTimer);
      this.settleSharpTimer = null;
    }
    // The deadline belongs to the last unsubscribe, never to subsequent animation frames.
    if (this.screencastStopTimer || !this.screencastActive || this.closed) return;
    this.screencastStopTimer = setTimeout(() => {
      this.screencastStopTimer = null;
      this.pauseScreencastIfIdle();
    }, SCREENCAST_HANDOFF_MS);
    this.screencastStopTimer.unref?.();
  }

  private screencastTarget(maxWidth: number) {
    return computeEffectiveScreencastTarget({
      maxWidth,
      viewportW: this.viewportW,
      viewportH: this.viewportH,
      viewportDpr: this.viewportDpr,
      backingScale: this.managedExternally ? 1 : this.backingScale,
    });
  }

  /** ABR must start from actual pixels, even when the viewer requests a wider stream. */
  get motionWidth(): number {
    return this.activeScreencastW || this.screencastTarget(this.screencastMaxW).width;
  }

  private async startScreencastNow(): Promise<void> {
    if (this.closed || !this.ws) return;
    this.lastCastTime = undefined;
    this.screencastActive = true;
    const safeQuality = Number.isFinite(this.screencastQuality) ? Math.min(90, Math.max(40, Math.round(this.screencastQuality))) : 68;
    const { width: targetW, height: targetH } = this.screencastTarget(this.screencastMaxW);
    this.activeScreencastW = targetW;
    this.activeScreencastH = targetH;
    this.activeScreencastQ = safeQuality;
    await this.cdp("Page.startScreencast", {
      format: "jpeg",
      quality: safeQuality,
      maxWidth: targetW,
      maxHeight: targetH,
      everyNthFrame: 1,
    }).catch(() => {
      this.screencastActive = false;
      this.activeScreencastW = 0;
      this.activeScreencastH = 0;
      this.activeScreencastQ = 0;
    });
  }

  // During captureScreenshot Chromium can briefly report the screenshot's backing
  // surface in device-independent pixels (e.g. 1280 * 1.5 / 2 = 960). It encodes a
  // different JPEG, sometimes delivered after the screenshot. Only filter this
  // exact geometry when the live stream proved the emulated viewport beforehand.
  private isScreenshotSurface(meta?: ScreencastMetadata): boolean {
    if (
      shouldFilterBackingSurfaceEchoFrame({
        meta,
        viewportW: this.viewportW,
        viewportH: this.viewportH,
        viewportDpr: this.viewportDpr,
        backingScale: this.backingScale,
        hasSharpenedJpeg: Boolean(this.sharpenedJpeg),
        screenshotActiveCount: this.screenshotActiveCount,
        awaitingPostScreenshotViewportFrame: this.awaitingPostScreenshotViewportFrame,
        lastCastMatchedViewport: this.lastCastMatchedViewport,
        castSeenForCurrentViewport: this.castSeenForCurrentViewport,
        hasExplicitViewport: this.hasExplicitViewport,
        managedExternally: this.managedExternally,
        isLoading: this.isLoading,
      })
    ) {
      return true;
    }
    const msSinceLastScreenshot =
      this.lastScreenshotAt > 0 ? Math.max(0, Date.now() - this.lastScreenshotAt) : Number.POSITIVE_INFINITY;
    return shouldFilterTransientScreenshotScreencastFrame({
      meta,
      viewportW: this.viewportW,
      viewportH: this.viewportH,
      viewportDpr: this.viewportDpr,
      backingScale: this.backingScale,
      hasSharpenedJpeg: Boolean(this.sharpenedJpeg),
      screenshotActiveCount: this.screenshotActiveCount,
      msSinceLastScreenshot,
      lastCastMatchedViewport: this.lastCastMatchedViewport,
      managedExternally: this.managedExternally,
      isLoading: this.isLoading,
    });
  }

  // Only a JPEG we actually publish can establish the geometry for a later
  // screenshot. Blank transitions and captureScreenshot echoes leave it intact.
  private acceptMotionFrame(data: string, now: number, meta?: ScreencastMetadata): boolean {
    if (this.dropBlankFrame(approxBase64ByteLen(data), now)) return false;
    const frame = this.latestFrame;
    if (
      data === this.sharpenedJpeg &&
      frame?.url === this.url &&
      frame.title === this.title &&
      frame.canGoBack === this.canGoBack &&
      frame.canGoForward === this.canGoForward
    ) return false;
    this.sharpenedJpeg = undefined;
    this.castSeenForCurrentViewport = true;
    const matchedViewport =
      typeof meta?.deviceWidth === "number" &&
      typeof meta?.deviceHeight === "number" &&
      meta.deviceWidth === this.viewportW &&
      meta.deviceHeight === this.viewportH;
    this.lastCastMatchedViewport = matchedViewport;
    if (matchedViewport && this.screenshotActiveCount === 0) {
      this.awaitingPostScreenshotViewportFrame = false;
    }
    return true;
  }

  private scheduleIdleSharpFrame(): void {
    if (this.closed || this.listeners.size === 0) return;
    const highQuality = (this.idleScreencast?.quality ?? this.screencastQuality) >= IDLE_SHARP_HIGH_QUALITY_THRESHOLD;
    const delayMs = highQuality ? IDLE_SHARP_PNG_DELAY_MS : IDLE_SHARP_JPEG_DELAY_MS;
    if (this.settleSharpTimer) {
      if (delayMs === this.settleSharpDelayMs && this.settleSharpTimer.refresh) {
        this.settleSharpTimer.refresh();
        return;
      }
      clearTimeout(this.settleSharpTimer);
    }
    this.settleSharpDelayMs = delayMs;
    this.settleSharpTimer = setTimeout(() => {
      this.settleSharpTimer = null;
      if (this.closed || this.listeners.size === 0) return;
      const source = this.latestFrame;
      if (source?.mime === "image/jpeg") this.sharpenedJpeg = source.data;
      if ((this.idleScreencast?.quality ?? this.screencastQuality) >= IDLE_SHARP_HIGH_QUALITY_THRESHOLD) {
        // Local loopback / high-quality direct LAN: settle to a lossless PNG (2x Retina clip
        // when the viewer requested HiDPI width on a 1x headless viewport) so thin UI fonts
        // render with zero 4:2:0 JPEG chroma blur and zero macOS headless 1/4-frame shrink.
        const maxViewportDim = Math.max(this.viewportW, this.viewportH);
        const wantsRetinaPng =
          this.viewportDpr <= 1 &&
          (this.idleScreencast?.maxWidth ?? this.screencastMaxW) >= Math.round(this.viewportW * IDLE_SHARP_RETINA_WIDTH_RATIO) &&
          maxViewportDim > 0 &&
          maxViewportDim * 2 <= IDLE_SHARP_PNG_MAX_DIM;
        void this.captureOnce(true, undefined, "png", wantsRetinaPng ? 2 : 1, source).catch(() => {});
        return;
      }
      void this.captureOnce(true, IDLE_SHARP_FALLBACK_JPEG_QUALITY, "jpeg", 1, source).catch(() => {});
    }, delayMs);
    this.settleSharpTimer.unref?.();
  }

  onNetworkChange(cb: () => void): () => void {
    this.networkChangeListeners.add(cb);
    return () => this.networkChangeListeners.delete(cb);
  }

  getLatestFrame(): PortalFramePayload | null {
    return this.latestFrame;
  }

  /** Subscribe to every CDP event of this page session (method, params). */
  onCdpEvent(cb: (method: string, params: any) => void): () => void {
    this.eventTaps.add(cb);
    return () => this.eventTaps.delete(cb);
  }

  /** Page console messages, uncaught errors and dialogs seen on this page (oldest first). */
  getPageEvents(opts?: { sinceSeq?: number; kinds?: CdpPageEvent["kind"][]; limit?: number }): CdpPageEvent[] {
    let list = this.pageEvents;
    if (opts?.sinceSeq !== undefined) list = list.filter((e) => e.seq > opts.sinceSeq!);
    if (opts?.kinds?.length) list = list.filter((e) => opts.kinds!.includes(e.kind));
    const limit = opts?.limit ?? 100;
    return list.slice(-Math.max(1, limit));
  }

  clearPageEvents(): void {
    this.pageEvents = [];
  }

  /** Records a popup this page opened (fed by the engine's popup adoption). */
  notePopup(label: string, url: string): void {
    this.pushPageEvent({ kind: "popup", text: label, url });
  }

  private pushPageEvent(e: Omit<CdpPageEvent, "seq" | "at">): void {
    this.pageEvents.push({ ...e, seq: ++this.pageEventSeq, at: Date.now() });
    if (this.pageEvents.length > PAGE_EVENT_LIMIT) this.pageEvents.splice(0, this.pageEvents.length - PAGE_EVENT_LIMIT);
  }

  private recordPageEvent(method: string, params: any): void {
    if (method === "Runtime.consoleAPICalled") {
      this.pushPageEvent({ kind: "console", level: String(params?.type ?? "log"), text: formatConsoleArgs(params?.args) });
    } else if (method === "Runtime.exceptionThrown") {
      const d = params?.exceptionDetails ?? {};
      const text = String(d.exception?.description ?? d.text ?? "Uncaught exception").slice(0, 2000);
      this.pushPageEvent({ kind: "pageerror", level: "error", text, ...(typeof d.url === "string" ? { url: d.url } : {}) });
    } else if (method === "Page.javascriptDialogOpening") {
      this.pushPageEvent({ kind: "dialog", level: String(params?.type ?? "alert"), text: String(params?.message ?? "") });
    }
  }

  getDialog(): CdpDialogState | null {
    return this.activeDialog;
  }

  setCursorOverlay(cursor: BrowserCursorOverlay | null): void {
    this.sharpenedJpeg = undefined;
    this.cursorOverlay = cursor;
    if (
      cursor === null &&
      this.latestFrame &&
      (this.latestFrame.cursorVisible || this.latestFrame.cursorX !== undefined || this.latestFrame.cursorY !== undefined)
    ) {
      const { cursorX: _cx, cursorY: _cy, cursorVisible: _cv, ...rest } = this.latestFrame;
      this.latestFrame = rest;
    }
  }

  getCursorOverlay(): BrowserCursorOverlay | null {
    return this.cursorOverlay;
  }

  getNetworkCount(): number {
    return this.networkEntries.length;
  }

  listNetwork(opts?: {
    filter?: string;
    resourceTypes?: string[];
    method?: string;
    status?: number;
    hasPostData?: boolean;
    limit?: number;
  }): BrowserNetworkEntry[] {
    return this.listNetworkWithMeta(opts).requests;
  }

  listNetworkWithMeta(opts?: {
    filter?: string;
    resourceTypes?: string[];
    method?: string;
    status?: number;
    hasPostData?: boolean;
    limit?: number;
  }): {
    requests: BrowserNetworkEntry[];
    totalBuffered: number;
    totalMatched: number;
    truncated: boolean;
  } {
    const types = opts?.resourceTypes?.length
      ? new Set(opts.resourceTypes.map((t) => t.trim().toLowerCase()))
      : null;
    const wantMethod = opts?.method?.trim().toUpperCase();
    const filtered = this.networkEntries.filter((e) => {
      if (types && !types.has((e.resourceType ?? "other").toLowerCase())) return false;
      if (wantMethod && e.method.toUpperCase() !== wantMethod) return false;
      if (opts?.status !== undefined && e.status !== opts.status) return false;
      if (opts?.hasPostData === true && !e.postData) return false;
      if (opts?.hasPostData === false && Boolean(e.postData)) return false;
      return matchUrlFilter(e.url, opts?.filter);
    });
    const limit = Math.max(1, Math.min(MAX_NETWORK_ENTRIES, opts?.limit ?? 120));
    const slice = filtered.slice(-limit).map((e) => ({ ...e }));
    return {
      requests: slice,
      totalBuffered: this.networkEntries.length,
      totalMatched: filtered.length,
      truncated: filtered.length > slice.length,
    };
  }

  setAuthBlackout(enabled: boolean): void {
    this.sharpenedJpeg = undefined;
    this.authBlackout = Boolean(enabled);
  }

  isAuthBlackout(): boolean {
    return this.authBlackout;
  }

  hasActiveWatchers(): boolean {
    return this.listeners.size > 0;
  }

  getFrameSeq(): number {
    return this.seq;
  }

  getNetworkSeq(): number {
    return this.networkSeq;
  }

  getNetworkSinceSeq(sinceSeq: number): BrowserNetworkEntry[] {
    const out: BrowserNetworkEntry[] = [];
    for (let i = this.networkEntries.length - 1; i >= 0; i -= 1) {
      const e = this.networkEntries[i]!;
      if (e.seq <= sinceSeq) break;
      out.push({ ...e });
    }
    return out.reverse();
  }

  getInflightRequestsSnapshot(): Array<{ url: string; resourceType?: string; startedAt: number }> {
    return [...this.inflightRequests.values()];
  }

  clearNetwork(): void {
    this.networkEntries = [];
    this.networkById.clear();
    this.evictedNetworkIds.clear();
    for (const cb of this.networkChangeListeners) cb();
  }

  async getNetworkBody(
    requestId: string,
    opts?: { maxBytes?: number; saveAs?: string; timeoutMs?: number },
  ): Promise<BrowserNetworkBodyResult> {
    if (this.authBlackout) {
      throw new Error("当前正处于私密登录/认证交接期间，已暂停读取网络响应体");
    }
    const meta = this.networkById.get(requestId);
    if (!meta) {
      if (this.inflightRequests.has(requestId)) {
        throw Object.assign(
          new Error("该网络请求尚未完成（仍在进行中），无法立即读取响应体；请先调用 waitForResponse() 等待完成，或改用 page.fetch() 主动拉取"),
          { code: "NETWORK_BODY_INFLIGHT" },
        );
      }
      if (this.evictedNetworkIds.has(requestId)) {
        throw Object.assign(
          new Error("该请求的响应缓存已从环形缓冲驱逐，无法读取正文；请重新触发请求后尽快读取或改用 waitForResponse({ includeBody: true })"),
          { code: "NETWORK_BODY_EVICTED" },
        );
      }
    } else {
      const eligibility = classifyNetworkBodyEligibility(meta);
      if (!eligibility.eligible) {
        throw Object.assign(new Error(eligibility.reason || "该网络请求不支持读取响应正文"), {
          code: eligibility.code ?? "NETWORK_BODY_UNAVAILABLE",
        });
      }
    }

    const effectiveTimeoutMs =
      typeof opts?.timeoutMs === "number" && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
        ? Math.min(CDP_NET_BODY_TIMEOUT_MS, Math.round(opts.timeoutMs))
        : CDP_NET_BODY_TIMEOUT_MS;

    const release = await this.netBodySemaphore.acquire(effectiveTimeoutMs, "Network.getResponseBody");
    let res: { body?: unknown; base64Encoded?: unknown } | undefined;
    try {
      res = await this.cdp("Network.getResponseBody", { requestId }, effectiveTimeoutMs);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/超时|timeout/i.test(msg)) {
        throw Object.assign(
          new Error(`读取网络响应体超时（${effectiveTimeoutMs}ms）：Chromium 响应缓冲繁忙或未落盘；建议改用 page.fetch() 或 waitForResponse({ includeBody: true })`),
          { code: "NETWORK_BODY_TIMEOUT" },
        );
      }
      if (/no resource with given identifier|evicted|not found/i.test(msg)) {
        this.evictedNetworkIds.add(requestId);
        throw Object.assign(
          new Error("Chromium 已驱逐该请求的响应体缓存，无法读取正文；请重新触发请求并使用 waitForResponse({ includeBody: true })"),
          { code: "NETWORK_BODY_EVICTED" },
        );
      }
      throw err;
    } finally {
      release();
    }
    const rawBody = typeof res?.body === "string" ? res.body : "";
    const base64Encoded = Boolean(res?.base64Encoded);
    let savedPath: string | undefined;
    if (opts?.saveAs !== undefined) {
      const dest = typeof opts.saveAs === "string" ? opts.saveAs.trim() : "";
      if (!dest || !isAbsolute(dest)) {
        throw new Error("net_body saveAs 必须是绝对路径");
      }
      mkdirSync(dirname(dest), { recursive: true });
      if (base64Encoded) {
        writeFileSync(dest, Buffer.from(rawBody, "base64"));
      } else {
        writeFileSync(dest, rawBody, "utf8");
      }
      savedPath = dest;
    }
    let body = rawBody;
    let decodedBase64 = false;
    if (base64Encoded && meta?.mimeType && /json|text|xml|javascript|html|css|form/i.test(meta.mimeType)) {
      try {
        body = Buffer.from(rawBody, "base64").toString("utf8");
        decodedBase64 = true;
      } catch {
        // keep base64
      }
    }
    const limit = clampMaxBodyBytes(opts?.maxBytes);
    const truncated = body.length > limit;
    if (truncated) body = body.slice(0, limit);
    let json: unknown = undefined;
    if (!base64Encoded || decodedBase64) {
      const trimmed = body.trim();
      if ((trimmed.startsWith("{") || trimmed.startsWith("[")) && !truncated) {
        try {
          json = JSON.parse(trimmed);
        } catch {
          // non-JSON text
        }
      }
    }
    return {
      requestId,
      url: meta?.url ?? "",
      status: meta?.status,
      mimeType: meta?.mimeType,
      base64Encoded: base64Encoded && !decodedBase64,
      body,
      ...(truncated ? { truncated: true } : {}),
      ...(savedPath ? { savedPath } : {}),
      ...(json !== undefined ? { json } : {}),
    };
  }

  async waitForResponse(
    filter: string,
    opts?: { includeBuffered?: boolean; status?: number; timeoutMs?: number; includeBody?: boolean },
  ): Promise<{
    entry: BrowserNetworkEntry;
    body?: BrowserNetworkBodyResult;
  }> {
    const includeBuffered = opts?.includeBuffered !== false;
    const needBody = opts?.includeBody !== false;
    const timeoutMs = Math.max(200, Math.min(60_000, opts?.timeoutMs ?? 12_000));
    const matches = (e: BrowserNetworkEntry): boolean => {
      if (needBody ? !e.completed : !e.completed && e.status === undefined) return false;
      if (opts?.status !== undefined && e.status !== opts.status) return false;
      return matchUrlFilter(e.url, filter);
    };

    if (includeBuffered) {
      for (let i = this.networkEntries.length - 1; i >= 0; i -= 1) {
        const e = this.networkEntries[i]!;
        if (e.seq < this.docWatermarkSeq) break;
        if (matches(e)) {
          const body = opts?.includeBody !== false ? await this.getNetworkBody(e.requestId).catch(() => undefined) : undefined;
          return { entry: { ...e }, ...(body ? { body } : {}) };
        }
      }
    }

    if (this.closed) {
      throw new Error("浏览器已关闭");
    }

    const entry = await new Promise<BrowserNetworkEntry>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        this.networkWatchers.delete(watcher);
        const cachedHits = this.networkEntries
          .filter((e) => e.fromCache && matchUrlFilter(e.url, filter))
          .slice(-3)
          .map((e) => e.url);
        const hint = cachedHits.length
          ? `（检测到缓存命中：${cachedHits.join(", ")}）`
          : "";
        reject(new Error(`等待接口响应超时（${timeoutMs}ms）：${filter}${hint}`));
      }, timeoutMs);
      timer.unref?.();
      const watcher = {
        onEntry: (e: BrowserNetworkEntry) => {
          if (settled || !matches(e)) return;
          settled = true;
          clearTimeout(timer);
          this.networkWatchers.delete(watcher);
          resolve({ ...e });
        },
        onClose: (err: Error) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          this.networkWatchers.delete(watcher);
          reject(err);
        },
      };
      this.networkWatchers.add(watcher);
    });

    const body = opts?.includeBody !== false ? await this.getNetworkBody(entry.requestId).catch(() => undefined) : undefined;
    return { entry, ...(body ? { body } : {}) };
  }

  private emitFrame(frame: PortalFramePayload): void {
    if (this.authBlackout) return;
    this.latestFrame = frame;
    for (const cb of this.listeners) cb(frame);
  }

  private notifyInflightChanged(): void {
    for (const cb of this.inflightChangeListeners) cb();
  }

  private signalDomContentLoaded(): void {
    this.domContentLoadedGen = Math.max(this.domContentLoadedGen, this.docGeneration);
    for (const fn of this.domContentResolvers) fn();
    this.domContentResolvers.clear();
  }

  private signalLoaded(): void {
    this.domContentLoadedGen = Math.max(this.domContentLoadedGen, this.docGeneration);
    this.loadEventGen = Math.max(this.loadEventGen, this.docGeneration);
    for (const fn of this.domContentResolvers) fn();
    this.domContentResolvers.clear();
    for (const fn of this.loadResolvers) fn();
    this.loadResolvers.clear();
    if (this.closed || this.listeners.size === 0) return;
    if (this.postLoadTimer) clearTimeout(this.postLoadTimer);
    this.postLoadTimer = setTimeout(() => {
      this.postLoadTimer = null;
      if (!this.closed && this.listeners.size > 0) void this.captureOnce(true);
    }, 120);
    this.postLoadTimer.unref?.();
  }

  /**
   * Document-generation aware `waitForLoadState("domcontentloaded" | "load" | "networkidle")`:
   * - Subscribes BEFORE probing `document.readyState` (zero race between check and event).
   * - Returns immediately (0 ms) when the current document already satisfies `"domcontentloaded"` / `"load"`.
   * - NEVER silently resolves on timeout or session close (always rejects with structured context).
   * - Tracks `"networkidle"` via independent frame-scoped in-flight HTTP set (excluding WebSocket & SSE)
   *   over a continuous `NETWORK_IDLE_QUIET_MS` quiet window without arbitrarily dropping normal long-polling.
   */
  async waitForLoadState(
    state: "domcontentloaded" | "load" | "networkidle" = "load",
    timeoutMs = 15_000,
  ): Promise<{ state: "domcontentloaded" | "load" | "networkidle"; documentGeneration: number; immediate: boolean }> {
    const safeTimeout = Math.max(50, Math.min(60_000, Math.round(timeoutMs)));
    if (this.closed) {
      throw new Error("浏览器页面已关闭，无法等待页面加载状态");
    }
    const startedAt = Date.now();

    const waitForDomOrLoad = async (
      target: "domcontentloaded" | "load",
      budgetMs: number,
    ): Promise<{ documentGeneration: number; immediate: boolean }> => {
      if (this.closed) throw new Error("浏览器页面已关闭");
      const targetGen = this.docGeneration;
      const resolverSet = target === "domcontentloaded" ? this.domContentResolvers : this.loadResolvers;
      let resolved = false;
      let resolveWait!: () => void;
      let rejectWait!: (err: Error) => void;
      const waitPromise = new Promise<void>((res, rej) => {
        resolveWait = res;
        rejectWait = rej;
      });
      const cleanup = () => {
        clearTimeout(timer);
        resolverSet.delete(onEvent);
        this.loadErrorWaiters.delete(onError);
      };
      const onEvent = () => {
        if (resolved) return;
        resolved = true;
        cleanup();
        resolveWait();
      };
      const onError = (err: Error) => {
        if (resolved) return;
        resolved = true;
        cleanup();
        rejectWait(err);
      };
      const timer = setTimeout(() => {
        if (resolved) return;
        resolved = true;
        cleanup();
        rejectWait(new Error(`等待页面达到 ${target} 状态超时（${budgetMs}ms，当前 URL：${this.url}）`));
      }, budgetMs);
      timer.unref?.();

      // Register waiter BEFORE probing document.readyState so no event can slip in between.
      resolverSet.add(onEvent);
      this.loadErrorWaiters.add(onError);

      try {
        const probe = await this.evalJson<{ readyState?: string; href?: string }>(
          `(function(){ return { readyState: String(document.readyState || ""), href: String(location.href || "") }; })()`,
          Math.min(budgetMs, 3_000),
        ).catch(() => null);
        if (this.closed) {
          onError(new Error("浏览器页面已关闭"));
        } else if (probe) {
          const rs = probe.readyState || "";
          const href = probe.href || "";
          const isStaleAboutBlankWhileNavigating =
            this.isLoading && href === "about:blank" && Boolean(this.url && this.url !== "about:blank");
          const satisfied =
            !isStaleAboutBlankWhileNavigating &&
            (target === "domcontentloaded"
              ? rs === "interactive" || rs === "complete"
              : rs === "complete") &&
            this.docGeneration === targetGen;
          if (satisfied) {
            if (!resolved) {
              resolved = true;
              cleanup();
              resolveWait();
            }
            return { documentGeneration: this.docGeneration, immediate: true };
          }
        }
      } catch {
        // fall through to waiter
      }

      await waitPromise;
      return { documentGeneration: this.docGeneration, immediate: false };
    };

    if (state === "domcontentloaded" || state === "load") {
      const r = await waitForDomOrLoad(state, safeTimeout);
      return { state, documentGeneration: r.documentGeneration, immediate: r.immediate };
    }

    // `networkidle`: ensure main document reached at least `domcontentloaded`, then wait for continuous quiet window.
    const dclRes = await waitForDomOrLoad("domcontentloaded", safeTimeout);
    const remaining = Math.max(50, safeTimeout - (Date.now() - startedAt));
    if (this.closed) throw new Error("浏览器页面已关闭");

    let quietImmediate = this.inflightRequests.size === 0;
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      let quietTimer: NodeJS.Timeout | null = null;

      const cleanup = () => {
        clearTimeout(hardTimer);
        if (quietTimer) {
          clearTimeout(quietTimer);
          quietTimer = null;
        }
        this.inflightChangeListeners.delete(onInflightChange);
        this.loadErrorWaiters.delete(onError);
      };

      const onError = (err: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };

      const rearmQuiet = () => {
        if (settled) return;
        if (quietTimer) {
          clearTimeout(quietTimer);
          quietTimer = null;
        }
        if (this.inflightRequests.size === 0) {
          quietTimer = setTimeout(() => {
            if (settled) return;
            if (this.inflightRequests.size === 0) {
              settled = true;
              cleanup();
              resolve();
            }
          }, NETWORK_IDLE_QUIET_MS);
          quietTimer.unref?.();
        } else {
          quietImmediate = false;
        }
      };

      const onInflightChange = () => {
        rearmQuiet();
      };

      const hardTimer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        const pending = [...this.inflightRequests.values()];
        const typeCounts = new Map<string, number>();
        for (const p of pending) {
          const t = p.resourceType || "other";
          typeCounts.set(t, (typeCounts.get(t) ?? 0) + 1);
        }
        const summary = [...typeCounts.entries()].map(([k, v]) => `${k}:${v}`).join(", ") || "unknown";
        reject(
          new Error(
            `等待页面达到 networkidle 状态超时（${safeTimeout}ms）：仍有 ${pending.length} 个未完成请求（${summary}）`,
          ),
        );
      }, remaining);
      hardTimer.unref?.();

      this.inflightChangeListeners.add(onInflightChange);
      this.loadErrorWaiters.add(onError);
      rearmQuiet();
    });

    return {
      state: "networkidle",
      documentGeneration: this.docGeneration,
      immediate: dclRes.immediate && quietImmediate,
    };
  }

  waitForLoadSignal(timeoutMs: number): Promise<void> {
    if (this.closed) return Promise.resolve();
    return new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.loadResolvers.delete(done);
        resolve();
      };
      const timer = setTimeout(done, timeoutMs);
      timer.unref?.();
      this.loadResolvers.add(done);
    });
  }

  private recordNetworkEntry(entry: BrowserNetworkEntry): void {
    this.evictedNetworkIds.delete(entry.requestId);
    this.networkById.set(entry.requestId, entry);
    this.networkEntries.push(entry);
    while (this.networkEntries.length > MAX_NETWORK_ENTRIES) {
      const old = this.networkEntries.shift();
      if (old) {
        this.networkById.delete(old.requestId);
        this.evictedNetworkIds.delete(old.requestId);
        this.evictedNetworkIds.add(old.requestId);
        while (this.evictedNetworkIds.size > MAX_EVICTED_NETWORK_IDS) {
          const oldestEvicted = this.evictedNetworkIds.values().next().value;
          if (oldestEvicted === undefined) break;
          this.evictedNetworkIds.delete(oldestEvicted);
        }
      }
    }
    for (const cb of this.networkChangeListeners) cb();
  }

  private notifyNetworkWatchers(entry: BrowserNetworkEntry): void {
    for (const w of [...this.networkWatchers]) w.onEntry(entry);
    for (const cb of this.networkChangeListeners) cb();
  }

  /** Rebinds a pre-warmed standby session to its claimed `portalId` in O(1) without reconnecting WS. */
  rebindPortalId(nextPortalId: string): void {
    this.viewerAudioWs = null;
    this.portalId = nextPortalId;
    if (this.latestFrame) {
      this.latestFrame = { ...this.latestFrame, portalId: nextPortalId };
    }
  }

  async connect(
    pageWsUrl: string,
    opts?: {
      skipInitialNavigate?: boolean;
      muteAudio?: boolean;
      viewerAudio?: ViewerAudioLease;
      skipDeviceMetricsOverride?: boolean;
      fastOpen?: boolean;
      initialViewport?: { width?: number; height?: number; dpr?: number } | null;
      viewport?: { width?: number; height?: number; dpr?: number } | null;
      viewportW?: number;
      viewportH?: number;
      dpr?: number;
      precomputedUa?: { cleanUa: string; userAgentMetadata: ChromiumClientHintsMetadata } | null;
      onResolvedUa?: (ua: { cleanUa: string; userAgentMetadata: ChromiumClientHintsMetadata }) => void;
      externalResize?: (width: number, height: number, dpr: number) => Promise<void>;
      windowBoundsResize?: (width: number, height: number) => Promise<void>;
    },
  ): Promise<void> {
    const requestedVp =
      opts?.initialViewport ??
      opts?.viewport ??
      (typeof opts?.viewportW === "number" && typeof opts?.viewportH === "number"
        ? { width: opts.viewportW, height: opts.viewportH, dpr: opts.dpr }
        : null);
    if (requestedVp) {
      const vp = normalizeInitialViewport(requestedVp);
      if (vp) this.applyViewport(vp.width, vp.height, vp.dpr);
    }
    this.viewerAudioWs = null;
    const audio = opts?.viewerAudio;
    this.managedExternally = Boolean(opts?.skipDeviceMetricsOverride);
    this.externalResizeHandler = opts?.externalResize ?? null;
    this.windowBoundsHandler = opts?.windowBoundsResize ?? null;
    const ws = new WebSocket(pageWsUrl);
    this.ws = ws;
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });

    ws.on("message", (raw) => {
      let msg: any;
      try {
        msg = JSON.parse(String(raw));
      } catch {
        return;
      }
      if (typeof msg.id === "number") {
        const p = this.pending.get(msg.id);
        if (!p) return;
        this.pending.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.error) p.reject(new Error(msg.error.message || "CDP error"));
        else p.resolve(msg.result);
        return;
      }

      if (typeof msg.method === "string" && msg.method !== "Page.screencastFrame") {
        this.recordPageEvent(msg.method, msg.params);
        for (const tap of this.eventTaps) {
          try {
            tap(msg.method, msg.params);
          } catch {
            // a script-side listener must never break the session
          }
        }
      }

      if (msg.method === "Page.screencastFrame" && msg.params?.data) {
        const sessionId = Number(msg.params.sessionId ?? 0);
        void this.cdp("Page.screencastFrameAck", { sessionId }).catch(() => {});
        if (this.listeners.size === 0) return this.scheduleScreencastStop();
        const meta: ScreencastMetadata | undefined = msg.params.metadata;
        if (this.isScreenshotSurface(meta)) return;
        const now = Date.now();
        if (this.isLateScreencast(meta?.timestamp, now)) return;
        const dataStr = String(msg.params.data);
        if (!this.hasExplicitViewport && this.managedExternally) {
          this.syncExternalFrameViewport(meta);
        }
        if (!this.acceptMotionFrame(dataStr, now, meta)) return;
        const rawBytes = Buffer.from(dataStr, "base64");
        this.emitFrame({
          portalId: this.portalId,
          seq: ++this.seq,
          mime: "image/jpeg",
          data: dataStr,
          rawBytes,
          byteLength: rawBytes.byteLength,
          width: this.viewportW,
          height: this.viewportH,
          url: this.url,
          title: this.title,
          canGoBack: this.canGoBack,
          canGoForward: this.canGoForward,
          ...(this.cursorOverlay
            ? {
                cursorX: Math.min(1, Math.max(0, this.cursorOverlay.x / Math.max(1, this.viewportW))),
                cursorY: Math.min(1, Math.max(0, this.cursorOverlay.y / Math.max(1, this.viewportH))),
                // Cursor overlay lifecycle is owned deterministically by ownership (`setCursorOverlay(null)`
                // on ownership exit / close), never dropped by a magic 5s timeout mid-thinking.
                cursorVisible: true,
              }
            : {}),
          at: now,
        });
        this.scheduleIdleSharpFrame();
      } else if (msg.method === "Page.frameStartedLoading") {
        this.isLoading = true;
        if (this.latestFrame || this.priorFramePresent) {
          this.transitionStartedAt = Date.now();
        }
      } else if (msg.method === "Page.frameNavigated" && !msg.params?.frame?.parentId) {
        const frameId = typeof msg.params?.frame?.id === "string" ? msg.params.frame.id : null;
        if (frameId) this.mainFrameId = frameId;
        this.docGeneration += 1;
        // Main document changed: drop any orphaned inflight request records from the previous document.
        if (this.inflightRequests.size > 0) {
          this.inflightRequests.clear();
          this.notifyInflightChanged();
        }
        const nextUrl = msg.params?.frame?.url;
        if (typeof nextUrl === "string" && nextUrl && !nextUrl.startsWith("chrome-error://") && nextUrl !== "about:blank") {
          this.url = nextUrl;
        }
        if (this.latestFrame || this.priorFramePresent) {
          this.transitionStartedAt = Date.now();
        }
        void this.refreshNavState();
      } else if (msg.method === "Page.domContentEventFired") {
        this.signalDomContentLoaded();
      } else if (
        msg.method === "Page.loadEventFired" ||
        (msg.method === "Page.frameStoppedLoading" &&
          (!this.mainFrameId || !msg.params?.frameId || msg.params.frameId === this.mainFrameId))
      ) {
        this.isLoading = false;
        void this.refreshNavState();
        this.signalLoaded();
      } else if (msg.method === "Runtime.executionContextCreated") {
        void this.refreshNavState();
      } else if (msg.method === "Page.javascriptDialogOpening") {
        this.activeDialog = {
          type: String(msg.params?.type ?? "alert"),
          message: String(msg.params?.message ?? ""),
          ...(typeof msg.params?.defaultPrompt === "string" ? { defaultPrompt: msg.params.defaultPrompt } : {}),
          ...(typeof msg.params?.url === "string" ? { url: msg.params.url } : {}),
        };
      } else if (msg.method === "Page.javascriptDialogClosed") {
        this.activeDialog = null;
      } else if (msg.method === "Network.requestWillBeSent") {
        const reqId = String(msg.params?.requestId ?? "");
        const req = msg.params?.request ?? {};
        const reqUrl = String(req.url ?? "");
        // Compare live redirect hops only; never retain another copy of the media URL.
        if (audio && msg.params?.type === "Media" && msg.params.redirectResponse) {
          try {
            const from = new URL(msg.params.redirectResponse.url).origin;
            if (from === "null" || from !== new URL(reqUrl).origin) audio.revoke();
          } catch {
            audio.revoke();
          }
        }
        if (!reqId || !reqUrl || reqUrl.startsWith("data:")) return;
        const seq = ++this.networkSeq;
        const resourceType = typeof msg.params?.type === "string" ? msg.params.type : undefined;
        if (resourceType === "Document" && !msg.params?.redirectResponse) {
          this.docWatermarkSeq = seq;
        }
        // Track active HTTP requests for `networkidle` independently of ring-buffer eviction.
        // Upgraded WebSockets & EventSource streams are excluded; normal XHR/fetch long-polls remain tracked.
        const rtLower = (resourceType ?? "").toLowerCase();
        if (rtLower !== "websocket" && rtLower !== "eventsource" && !reqUrl.startsWith("ws://") && !reqUrl.startsWith("wss://")) {
          this.inflightRequests.set(reqId, { url: sanitizeNetworkUrl(reqUrl), resourceType, startedAt: Date.now() });
          this.notifyInflightChanged();
        }
        const entry: BrowserNetworkEntry = {
          requestId: reqId,
          seq,
          method: String(req.method ?? "GET"),
          url: this.authBlackout ? sanitizeNetworkUrl(reqUrl) : reqUrl,
          resourceType,
          startedAt: Date.now(),
          completed: false,
          ...(this.authBlackout ? {} : { requestHeaders: normalizeHeaders(req.headers) }),
          ...(!this.authBlackout && typeof req.postData === "string" ? { postData: req.postData.slice(0, 8192) } : {}),
        };
        this.recordNetworkEntry(entry);
      } else if (msg.method === "Network.responseReceived") {
        const reqId = String(msg.params?.requestId ?? "");
        const resp = msg.params?.response ?? {};
        const mimeLower = String(resp.mimeType ?? "").toLowerCase();
        // Exclude Server-Sent Events (`text/event-stream`) streams from blocking `networkidle`.
        if (mimeLower.includes("text/event-stream") && this.inflightRequests.delete(reqId)) {
          this.notifyInflightChanged();
        }
        let entry = this.networkById.get(reqId);
        if (!entry) {
          const reqUrl = String(resp.url ?? "");
          if (!reqId || !reqUrl || reqUrl.startsWith("data:")) return;
          entry = {
            requestId: reqId,
            seq: ++this.networkSeq,
            method: "GET",
            url: this.authBlackout ? sanitizeNetworkUrl(reqUrl) : reqUrl,
            resourceType: typeof msg.params?.type === "string" ? msg.params.type : undefined,
            startedAt: Date.now(),
            completed: false,
          };
          this.recordNetworkEntry(entry);
        }
        entry.status = typeof resp.status === "number" ? resp.status : entry.status;
        entry.statusText = typeof resp.statusText === "string" ? resp.statusText : entry.statusText;
        entry.mimeType = typeof resp.mimeType === "string" ? resp.mimeType : entry.mimeType;
        if (typeof msg.params?.type === "string" && !entry.resourceType) entry.resourceType = msg.params.type;
        if (resp.fromDiskCache || resp.fromServiceWorker || resp.fromPrefetchCache) entry.fromCache = true;
        if (!this.authBlackout) {
          entry.responseHeaders = normalizeHeaders(resp.headers);
        }
        entry.durationMs = Math.max(0, Date.now() - entry.startedAt);
        this.notifyNetworkWatchers(entry);
      } else if (msg.method === "Network.requestServedFromCache") {
        const reqId = String(msg.params?.requestId ?? "");
        if (this.inflightRequests.delete(reqId)) {
          this.notifyInflightChanged();
        }
        const entry = this.networkById.get(reqId);
        if (entry) entry.fromCache = true;
      } else if (msg.method === "Network.loadingFinished") {
        const reqId = String(msg.params?.requestId ?? "");
        if (this.inflightRequests.delete(reqId)) {
          this.notifyInflightChanged();
        }
        const entry = this.networkById.get(reqId);
        if (entry) {
          entry.completed = true;
          entry.durationMs = Math.max(0, Date.now() - entry.startedAt);
          if (typeof msg.params?.encodedDataLength === "number") {
            entry.encodedDataLength = msg.params.encodedDataLength;
          }
          this.notifyNetworkWatchers(entry);
        }
      } else if (msg.method === "Network.loadingFailed") {
        const reqId = String(msg.params?.requestId ?? "");
        if (this.inflightRequests.delete(reqId)) {
          this.notifyInflightChanged();
        }
        const entry = this.networkById.get(reqId);
        if (entry) {
          entry.completed = true;
          entry.failed = true;
          entry.errorText = typeof msg.params?.errorText === "string" ? msg.params.errorText : "failed";
          entry.durationMs = Math.max(0, Date.now() - entry.startedAt);
          this.notifyNetworkWatchers(entry);
        }
      }
    });

    ws.on("close", () => {
      audio?.revoke();
      this.close();
    });

    // Parallelize all independent CDP setup round-trips instead of awaiting 9 serial calls.
    const uaPromise = opts?.precomputedUa
      ? Promise.resolve(opts.precomputedUa)
      : this.cdp("Browser.getVersion", {}, 2_000)
          .then((ver) => {
            const resolved = resolveUaFromBrowserVersion(ver, process.platform);
            opts?.onResolvedUa?.(resolved);
            return resolved;
          })
          .catch(() => {
            const resolved = resolveUaFromBrowserVersion(null, process.platform);
            opts?.onResolvedUa?.(resolved);
            return resolved;
          });

    if (!this.managedExternally) {
      this.hasExplicitViewport = true;
    }

    const enableNetwork = () => this.cdp("Network.enable", {
      maxTotalBufferSize: 32 * 1024 * 1024,
      maxResourceBufferSize: 16 * 1024 * 1024,
    }).catch(() => audio?.revoke());
    if (audio) {
      await enableNetwork();
      if (audio.current() && !this.managedExternally && opts?.muteAudio === false) this.viewerAudioWs = ws;
    }
    await Promise.all([
      this.cdp("Page.enable", {}),
      this.cdp("Runtime.enable", {}),
      this.cdp("DOM.enable", {}).catch(() => {}),
      ...(!audio ? [enableNetwork()] : []),
      this.cdp("Emulation.setFocusEmulationEnabled", { enabled: true }).catch(() => {}),
      this.cdp("Page.addScriptToEvaluateOnNewDocument", {
        source: STEALTH_NEW_DOCUMENT_SCRIPT,
      }).catch(() => {}),
      ...(opts?.muteAudio !== false || (audio && !this.hasViewerAudioConnection())
        ? [
            this.cdp("Page.addScriptToEvaluateOnNewDocument", {
              source: MUTE_MEDIA_SCRIPT,
            }).catch(() => {}),
            this.cdp("Runtime.evaluate", {
              expression: MUTE_MEDIA_SCRIPT,
              silent: true,
            }).catch(() => {}),
          ]
        : []),
      uaPromise.then((ua) =>
        this.cdp("Emulation.setUserAgentOverride", {
          userAgent: ua.cleanUa,
          userAgentMetadata: ua.userAgentMetadata,
          acceptLanguage: DEFAULT_ACCEPT_LANGUAGE,
        }).catch(() => {}),
      ),
      ...(!this.managedExternally
        ? [
            this.cdp("Emulation.setDeviceMetricsOverride", {
              width: this.viewportW,
              height: this.viewportH,
              deviceScaleFactor: this.viewportDpr,
              mobile: false,
            }).catch(() => {}),
          ]
        : []),
    ]);

    // Demand-driven screencast: only stream frames while an active viewer is attached (saves CPU/battery when idle).
    if (this.listeners.size > 0) {
      await this.startScreencastNow();
    }

    const isBlankTarget = !this.url || this.url === "about:blank";
    if (!opts?.skipInitialNavigate && !isBlankTarget) {
      if (opts?.fastOpen) {
        void this.cdp("Page.navigate", { url: this.url }).catch(() => {});
        return;
      }
      const loadWait = this.waitForLoadSignal(4_000);
      await this.cdp("Page.navigate", { url: this.url }).catch(() => {});
      await loadWait;
    }
    if (!isBlankTarget) {
      await this.refreshNavState();
      // Decouple spectator screenshot capture from initial connect/navigation latency:
      // only schedule an async capture when at least one live viewer is subscribed.
      if (!opts?.skipInitialNavigate && !opts?.fastOpen && this.listeners.size > 0) {
        void this.captureOnce(true);
      }
    }
  }

  async rawCdp(method: string, params: Record<string, unknown> = {}, timeoutMs = 15_000): Promise<any> {
    if (method === "Page.captureScreenshot") {
      this.screenshotActiveCount += 1;
      this.awaitingPostScreenshotViewportFrame = true;
      try {
        return await this.cdp(method, params, timeoutMs);
      } finally {
        this.screenshotActiveCount = Math.max(0, this.screenshotActiveCount - 1);
        this.lastScreenshotAt = Date.now();
      }
    }
    return this.cdp(method, params, timeoutMs);
  }

  async evalJson<T = unknown>(expression: string, timeoutMs = CDP_EVAL_DEFAULT_TIMEOUT_MS): Promise<T> {
    const safeTimeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.round(timeoutMs) : CDP_EVAL_DEFAULT_TIMEOUT_MS;
    const waitBudget = Math.min(safeTimeoutMs, CDP_EVAL_QUEUE_MAX_WAIT_MS);
    const release = await this.evalSemaphore.acquire(waitBudget, "Runtime.evaluate");
    this.evalActiveCount += 1;
    let reliefTimer: NodeJS.Timeout | null = null;
    const pauseScreencastForRelief = () => {
      if (this.closed || !this.screencastActive || this.screencastPausedForEvalRelief) return;
      this.screencastPausedForEvalRelief = true;
      this.screencastActive = false;
      void this.cdp("Page.stopScreencast", {}, CDP_LIGHTWEIGHT_FALLBACK_TIMEOUT_MS).catch(() => {});
    };
    const reliefDelayMs = Math.min(CDP_EVAL_SLOW_RELIEF_MS, Math.max(250, Math.floor(safeTimeoutMs / 2)));
    if (this.screencastActive && !this.screencastPausedForEvalRelief) {
      reliefTimer = setTimeout(pauseScreencastForRelief, reliefDelayMs);
      reliefTimer.unref?.();
    }
    try {
      const res = await this.cdp(
        "Runtime.evaluate",
        {
          expression,
          returnByValue: true,
          awaitPromise: true,
        },
        safeTimeoutMs,
      );
      if (res?.exceptionDetails) {
        throw new Error(String(res.exceptionDetails.text || res.exceptionDetails.exception?.description || "Page evaluate error"));
      }
      return res?.result?.value as T;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/超时|timeout/i.test(msg)) {
        pauseScreencastForRelief();
      }
      throw err;
    } finally {
      if (reliefTimer) clearTimeout(reliefTimer);
      this.evalActiveCount = Math.max(0, this.evalActiveCount - 1);
      if (this.evalActiveCount === 0 && this.screencastPausedForEvalRelief) {
        this.screencastPausedForEvalRelief = false;
        if (!this.closed && this.listeners.size > 0 && !this.screencastActive) {
          void this.startScreencastNow();
        }
      }
      release();
    }
  }

  /**
   * Lightweight CDP-level fallback when `Runtime.evaluate` times out on a saturated SPA main thread.
   * Reads Accessibility tree / shallow DOM metadata without running JavaScript in the page.
   */
  async captureLightweightDomFallback(
    timeoutMs = CDP_LIGHTWEIGHT_FALLBACK_TIMEOUT_MS,
  ): Promise<{ url: string; title: string; text: string; lines: string[]; degraded: true }> {
    const budget = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.round(timeoutMs) : CDP_LIGHTWEIGHT_FALLBACK_TIMEOUT_MS;
    const lines: string[] = [];
    let rootAxTitle = "";
    const axRes = await this.cdp("Accessibility.getFullAXTree", { depth: 3 }, budget).catch(() => null);
    const nodes = Array.isArray(axRes?.nodes) ? axRes.nodes : [];
    for (const node of nodes) {
      if (lines.length >= 60) break;
      const role = typeof node?.role?.value === "string" ? node.role.value : "";
      const name = typeof node?.name?.value === "string" ? node.name.value.trim() : "";
      if (role === "RootWebArea" && name && !rootAxTitle) {
        rootAxTitle = name.slice(0, 140);
      }
      if (!name || role === "none" || role === "generic" || role === "InlineTextBox") continue;
      lines.push(`[${role || "node"}] ${name.slice(0, 140)}`);
    }
    if (lines.length === 0) {
      const docRes = await this.cdp("DOM.getDocument", { depth: 2 }, budget).catch(() => null);
      const docUrl = typeof docRes?.root?.documentURL === "string" ? docRes.root.documentURL : "";
      if (docUrl && !docUrl.startsWith("chrome-error://")) this.url = docUrl;
    }
    const resolvedTitle =
      rootAxTitle && (!this.title || this.title === this.url) ? rootAxTitle : this.title || rootAxTitle || "";
    const header = [
      `Title: ${resolvedTitle || "(loading)"}`,
      `URL: ${this.url || "about:blank"}`,
      "[degraded: Runtime.evaluate 超时，已自动暂停截屏降压并降级为轻量无障碍/DOM 摘要；如需完整画面请改用 screenshot]",
    ];
    const body = lines.length > 0 ? lines : ["(页面主线程繁忙，暂无可提取无障碍节点)"];
    const allLines = [...header, ...body];
    return {
      url: this.url || "about:blank",
      title: resolvedTitle,
      text: allLines.join("\n"),
      lines: allLines,
      degraded: true,
    };
  }

  async navigateTo(
    url: string,
    timeoutMs = 15_000,
    opts?: { fastOpen?: boolean },
  ): Promise<{ url: string; title: string }> {
    const raw = typeof url === "string" ? url.trim() : "";
    if (!raw) {
      throw new Error("导航 URL 不能为空");
    }
    let next: string;
    if (/^about:/i.test(raw)) {
      if (raw.toLowerCase() !== "about:blank") {
        throw new Error(`不允许导航到不安全的 about 协议地址：${raw}`);
      }
      next = "about:blank";
    } else if (/^(?:https?|file):\/\//i.test(raw)) {
      next = raw;
    } else if (/^(?:javascript|data|vbscript|blob|filesystem|chrome|chrome-extension|devtools|view-source|ws|wss|ftp|mailto|tel):/i.test(raw)) {
      throw new Error(`不允许导航到不安全的协议地址：${raw}`);
    } else if (/^[a-z][a-z0-9+.-]*:/i.test(raw) && !/^[a-z0-9.-]+:\d+(?:[/?#]|$)/i.test(raw)) {
      throw new Error(`不支持的 URL 协议：${raw}`);
    } else {
      next = `https://${raw}`;
    }
    this.markTransitionStart(Boolean(this.latestFrame));
    if (opts?.fastOpen) {
      this.url = next;
      void this.cdp("Page.navigate", { url: next }, timeoutMs).catch(() => {});
      return { url: this.url, title: this.title };
    }
    const loadWait = this.waitForLoadSignal(Math.min(timeoutMs, 10_000));
    await this.cdp("Page.navigate", { url: next }, timeoutMs);
    this.url = next;
    await loadWait;
    await this.refreshNavState();
    // Never block scripted goto() on a synchronous spectator screenshot when no viewer is watching.
    if (this.listeners.size > 0) {
      void this.captureOnce(true);
    }
    return { url: this.url, title: this.title };
  }

  async reload(timeoutMs = 15_000, opts?: { fastOpen?: boolean }): Promise<{ url: string; title: string }> {
    this.markTransitionStart(Boolean(this.latestFrame));
    if (opts?.fastOpen) {
      void this.cdp("Page.reload", {}, timeoutMs).catch(() => {});
      return { url: this.url, title: this.title };
    }
    const loadWait = this.waitForLoadSignal(Math.min(timeoutMs, 10_000));
    await this.cdp("Page.reload", {}, timeoutMs);
    await loadWait;
    await this.refreshNavState();
    if (this.listeners.size > 0) {
      void this.captureOnce(true);
    }
    return { url: this.url, title: this.title };
  }

  async goBackOrForward(
    dir: "back" | "forward",
    timeoutMs = 10_000,
    opts?: { fastOpen?: boolean },
  ): Promise<{ url: string; title: string; moved: boolean }> {
    const hist = await this.cdp("Page.getNavigationHistory", {});
    const idx = Number(hist?.currentIndex ?? 0);
    const entries = Array.isArray(hist?.entries) ? hist.entries : [];
    const target = entries[dir === "back" ? idx - 1 : idx + 1];
    if (target?.id === undefined) return { url: this.url, title: this.title, moved: false };
    this.markTransitionStart(Boolean(this.latestFrame));
    if (opts?.fastOpen) {
      if (typeof target.url === "string" && target.url) this.url = target.url;
      if (typeof target.title === "string" && target.title) this.title = target.title;
      void this.cdp("Page.navigateToHistoryEntry", { entryId: target.id }).catch(() => {});
      return { url: this.url, title: this.title, moved: true };
    }
    const loadWait = this.waitForLoadSignal(Math.min(timeoutMs, 6_000));
    await this.cdp("Page.navigateToHistoryEntry", { entryId: target.id });
    await loadWait;
    await this.refreshNavState();
    await this.captureOnce(true);
    return { url: this.url, title: this.title, moved: true };
  }

  async clickPoint(x: number, y: number, opts?: { button?: "left" | "right" | "middle"; clickCount?: number; holdMs?: number; timeoutMs?: number; budget?: HumanInputBudget }): Promise<void> {
    const button = opts?.button ?? "left";
    const clickCount = opts?.clickCount ?? 1;
    const buttonsMask = button === "right" ? 2 : button === "middle" ? 4 : 1;
    const budget = opts?.budget;
    const stepMs = () => (budget ? budget.remainingMs() : (opts?.timeoutMs ?? HUMAN_INPUT_CDP_TIMEOUT_MS));
    const assertActive = () => { if (budget && (budget.signal.aborted || budget.remainingMs() <= 0)) throw new HumanInputTimeoutError("CDP Input.dispatchMouseEvent 已超时取消"); };
    const holdMs = typeof opts?.holdMs === "number" && Number.isFinite(opts.holdMs) && opts.holdMs > 0 ? Math.min(MAX_KEY_HOLD_MS, Math.round(opts.holdMs)) : 0;
    const cx = Math.round(x);
    const cy = Math.round(y);
    assertActive();
    this.lastMousePos = { x: cx, y: cy };
    await this.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: cx, y: cy, button: "none", buttons: 0 }, stepMs(), budget);
    assertActive();
    await this.cdp("Input.dispatchMouseEvent", { type: "mousePressed", x: cx, y: cy, button, buttons: buttonsMask, clickCount }, stepMs(), budget);
    this.heldMouseButtons.set(button, { x: cx, y: cy });
    try {
      if (holdMs > 0) await new Promise((r) => setTimeout(r, holdMs));
    } finally {
      this.heldMouseButtons.delete(button);
      await this.cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x: cx, y: cy, button, buttons: 0, clickCount }, HUMAN_INPUT_CDP_TIMEOUT_MS);
    }
  }

  async hoverPoint(x: number, y: number): Promise<void> {
    const cx = Math.round(x);
    const cy = Math.round(y);
    this.lastMousePos = { x: cx, y: cy };
    await this.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: cx, y: cy, button: "none", buttons: 0 });
  }

  async dragPoints(
    x1: number,
    y1: number,
    x2: number,
    y2: number,
    steps = 8,
    opts?: { button?: "left" | "right" | "middle"; durationMs?: number; signal?: AbortSignal },
  ): Promise<void> {
    const button = opts?.button ?? "left";
    const buttonsMask = button === "right" ? 2 : button === "middle" ? 4 : 1;
    const clampedSteps = Math.max(MIN_DRAG_STEPS, Math.min(MAX_DRAG_STEPS, Math.round(steps || 8)));
    const durationMs =
      typeof opts?.durationMs === "number" && Number.isFinite(opts.durationMs) && opts.durationMs > 0
        ? Math.min(MAX_DRAG_DURATION_MS, Math.round(opts.durationMs))
        : 0;
    const stepDelayMs = durationMs > 0 ? Math.max(MIN_DRAG_STEP_DELAY_MS, Math.round(durationMs / clampedSteps)) : 0;
    const sx = Math.round(x1);
    const sy = Math.round(y1);
    const ex = Math.round(x2);
    const ey = Math.round(y2);
    if (opts?.signal?.aborted) return;
    this.lastMousePos = { x: sx, y: sy };
    await this.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: sx, y: sy, button: "none", buttons: 0 });
    await this.cdp("Input.dispatchMouseEvent", { type: "mousePressed", x: sx, y: sy, button, buttons: buttonsMask, clickCount: 1 });
    this.heldMouseButtons.set(button, { x: sx, y: sy });
    let lastX = sx;
    let lastY = sy;
    try {
      for (let i = 1; i <= clampedSteps; i += 1) {
        if (this.closed || opts?.signal?.aborted) break;
        const ix = Math.round(x1 + ((x2 - x1) * i) / clampedSteps);
        const iy = Math.round(y1 + ((y2 - y1) * i) / clampedSteps);
        lastX = ix;
        lastY = iy;
        this.lastMousePos = { x: ix, y: iy };
        this.heldMouseButtons.set(button, { x: ix, y: iy });
        await this.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: ix, y: iy, button, buttons: buttonsMask });
        if (stepDelayMs > 0 && !opts?.signal?.aborted) {
          await new Promise<void>((resolve) => {
            const t = setTimeout(() => {
              opts?.signal?.removeEventListener("abort", onAbort);
              resolve();
            }, stepDelayMs);
            const onAbort = () => {
              clearTimeout(t);
              resolve();
            };
            opts?.signal?.addEventListener("abort", onAbort, { once: true });
          });
        }
      }
    } finally {
      this.heldMouseButtons.delete(button);
      const releaseX = opts?.signal?.aborted ? lastX : ex;
      const releaseY = opts?.signal?.aborted ? lastY : ey;
      this.lastMousePos = { x: releaseX, y: releaseY };
      await this.cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x: releaseX, y: releaseY, button, buttons: 0, clickCount: 1 }).catch(() => {});
    }
  }

  async wheelAt(x: number, y: number, deltaX: number, deltaY: number): Promise<void> {
    await this.cdp("Input.dispatchMouseEvent", {
      type: "mouseWheel",
      x: Math.round(x),
      y: Math.round(y),
      deltaX,
      deltaY,
    });
  }

  async insertText(text: string, timeoutMs = HUMAN_INPUT_CDP_TIMEOUT_MS, budget?: HumanInputBudget): Promise<void> {
    if (!text) return;
    await this.cdp("Input.insertText", { text }, budget ? budget.remainingMs() : timeoutMs, budget);
  }

  private static isModifierChord(chord: string): boolean {
    if (chord.includes("+")) return false;
    const low = chord.trim().toLowerCase();
    return (
      low === "shift" ||
      low === "shiftleft" ||
      low === "shiftright" ||
      low === "control" ||
      low === "ctrl" ||
      low === "controlleft" ||
      low === "controlright" ||
      low === "alt" ||
      low === "option" ||
      low === "altleft" ||
      low === "altright" ||
      low === "meta" ||
      low === "cmd" ||
      low === "command" ||
      low === "super" ||
      low === "metaleft" ||
      low === "metaright" ||
      low === "controlormeta"
    );
  }

  private collectHeldModifierChords(): string[] {
    const mods: string[] = [];
    for (const entry of this.heldKeys.values()) {
      if (CdpSession.isModifierChord(entry.chord)) {
        mods.push(entry.chord);
      }
    }
    return mods;
  }

  /**
   * Ensures an interactive surface (`<canvas>`, `<video>`, or focusable `[tabindex]`) has keyboard
   * focus when `document.activeElement` is `BODY` / `HTML` / `null`, without stealing pointer lock
   * or emitting any synthetic click.
   */
  async ensureInteractiveFocus(): Promise<boolean> {
    if (this.closed) {
      this.lastFocusEditable = false;
      return false;
    }
    try {
      const state = await this.evalJson<{ focused: boolean; editable: boolean } | boolean>(
        `(function(){
          var isEditable = ${SHADOW_PIERCING_IS_EDITABLE_FOCUS_JS};
          try {
            if (document.pointerLockElement) return { focused: true, editable: false };
            var ae = document.activeElement;
            if (ae && ae !== document.body && ae !== document.documentElement) {
              if (typeof window.focus === 'function' && !document.hasFocus()) window.focus();
              return { focused: true, editable: isEditable(document) };
            }
            if (typeof window.focus === 'function') window.focus();
            var isVis = function(el) {
              if (!el || !el.getBoundingClientRect) return false;
              var cs = getComputedStyle(el);
              if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) === 0) return false;
              var r = el.getBoundingClientRect();
              return r.width >= 2 && r.height >= 2;
            };
            var bestMedia = null;
            var bestArea = 0;
            var mediaList = document.querySelectorAll('canvas, video');
            for (var i = 0; i < mediaList.length; i++) {
              var m = mediaList[i];
              if (!isVis(m)) continue;
              var r = m.getBoundingClientRect();
              var area = r.width * r.height;
              if (area > bestArea) {
                bestArea = area;
                bestMedia = m;
              }
            }
            var target = bestMedia;
            if (!target) {
              var tabEls = document.querySelectorAll('[tabindex]');
              for (var j = 0; j < tabEls.length; j++) {
                var t = tabEls[j];
                if (t === document.body || t === document.documentElement || !isVis(t)) continue;
                target = t;
                break;
              }
            }
            if (target) {
              if (!target.hasAttribute('tabindex') && (target.tagName === 'CANVAS' || target.tagName === 'VIDEO')) {
                target.setAttribute('tabindex', '-1');
              }
              if (typeof target.focus === 'function') {
                try { target.focus({ preventScroll: true }); } catch (_) { target.focus(); }
                return { focused: document.activeElement === target, editable: isEditable(document) };
              }
            }
            return { focused: false, editable: isEditable(document) };
          } catch (_) {
            return { focused: false, editable: false };
          }
        })()`,
        INTERACTIVE_FOCUS_TIMEOUT_MS,
      );
      if (state && typeof state === "object" && "editable" in state) {
        this.lastFocusEditable = Boolean(state.editable);
        return Boolean(state.focused);
      }
      // Compatibility with unit-test CDP stubs that return bare booleans or `{}` without `Runtime.evaluate` values.
      if (typeof state === "boolean") {
        this.lastFocusEditable = state;
        return state;
      }
      this.lastFocusEditable = true;
      return false;
    } catch {
      this.lastFocusEditable = false;
      return false;
    }
  }

  /** Returns a snapshot of currently tracked held keyboard chords and mouse buttons. */
  getHeldInputs(): { keys: string[]; mouseButtons: Array<"left" | "right" | "middle"> } {
    return {
      keys: [...this.heldKeys.values()].map((entry) => entry.chord),
      mouseButtons: [...this.heldMouseButtons.keys()],
    };
  }

  /** Releases every tracked held keyboard key and mouse button in reverse order (safe on error/handoff/abort). */
  async releaseAllHeldInputs(): Promise<{
    releasedKeys: string[];
    releasedMouseButtons: Array<"left" | "right" | "middle">;
  }> {
    const keyEntries = [...this.heldKeys.values()].reverse();
    const mouseEntries = [...this.heldMouseButtons.entries()].reverse();
    const releasedKeys: string[] = [];
    const releasedMouseButtons: Array<"left" | "right" | "middle"> = [];

    for (const entry of keyEntries) {
      releasedKeys.push(entry.chord);
      await this.keyHalf("up", entry.chord).catch(() => {});
    }
    this.heldKeys.clear();

    for (const [btn, pos] of mouseEntries) {
      releasedMouseButtons.push(btn);
      await this.mouseButton("up", pos.x, pos.y, btn).catch(() => {});
    }
    this.heldMouseButtons.clear();

    return { releasedKeys, releasedMouseButtons };
  }

  async pressKey(chord: string, extraModifiers: string[] = [], timeoutMs = HUMAN_INPUT_CDP_TIMEOUT_MS, budget?: HumanInputBudget): Promise<void> {
    const stepMs = () => (budget ? budget.remainingMs() : timeoutMs);
    const assertActive = () => {
      if (budget && (budget.signal.aborted || budget.remainingMs() <= 0)) {
        throw new HumanInputTimeoutError("CDP Input.dispatchKeyEvent 已超时取消");
      }
    };
    assertActive();
    await this.ensureInteractiveFocus().catch(() => false);
    assertActive();
    const mergedModifiers = extraModifiers.length ? extraModifiers : this.collectHeldModifierChords();
    const { def, modifiers, commands } = parseCdpKeyChord(chord, mergedModifiers);
    await this.cdp("Input.dispatchKeyEvent", buildCdpKeyDownPayload({ def, modifiers, commands, isEditableFocus: this.lastFocusEditable }), stepMs(), budget);
    try {
      if (!this.lastFocusEditable && def.key === "Enter" && modifiers === 0 && def.text && !(budget?.signal.aborted || stepMs() <= 0)) {
        await this.cdp("Input.dispatchKeyEvent", { type: "char", key: def.key, code: def.code, modifiers, text: def.text, unmodifiedText: def.text, windowsVirtualKeyCode: def.windowsVirtualKeyCode, nativeVirtualKeyCode: def.windowsVirtualKeyCode }, stepMs(), budget);
      }
    } finally {
      await this.cdp("Input.dispatchKeyEvent", { type: "keyUp", key: def.key, code: def.code, modifiers, windowsVirtualKeyCode: def.windowsVirtualKeyCode, nativeVirtualKeyCode: def.windowsVirtualKeyCode }, HUMAN_INPUT_CDP_TIMEOUT_MS);
    }
  }

  /**
   * Presses and holds one or more keys simultaneously for `holdMs` with continuous `autoRepeat: true`
   * ticks at `KEY_HOLD_REPEAT_INTERVAL_MS`, interactive canvas/video focus protection, modifier
   * bitmask propagation, instant `AbortSignal` interruption, and guaranteed reverse-order release inside `finally`.
   */
  async holdKeys(chords: string[], holdMs: number, opts?: { signal?: AbortSignal }): Promise<void> {
    const unique = [...new Set(chords.map((c) => c.trim()).filter(Boolean))].slice(0, MAX_CONCURRENT_HOLD_KEYS);
    if (!unique.length || opts?.signal?.aborted) return;
    const boundedMs = Math.max(MIN_KEY_HOLD_MS, Math.min(MAX_KEY_HOLD_MS, Math.round(holdMs)));
    const pressed: string[] = [];
    const activeModifiers: string[] = this.collectHeldModifierChords();
    const signal = opts?.signal;
    await this.ensureInteractiveFocus().catch(() => false);
    if (signal?.aborted) return;
    try {
      for (const chord of unique) {
        if (this.closed || signal?.aborted) break;
        if (CdpSession.isModifierChord(chord) && !activeModifiers.includes(chord)) {
          activeModifiers.push(chord);
        }
        await this.keyHalf("down", chord, activeModifiers, { skipFocus: true });
        pressed.push(chord);
      }
      const holdStartedAt = Date.now();
      const deadline = holdStartedAt + boundedMs;
      let nextRepeatAt = holdStartedAt + KEY_HOLD_REPEAT_INTERVAL_MS;
      const nonModifierPressed = pressed.filter((c) => !CdpSession.isModifierChord(c));
      const repeatTargets = nonModifierPressed.length > 0 ? nonModifierPressed : pressed;
      while (!this.closed && !signal?.aborted) {
        const now = Date.now();
        if (now >= deadline) break;
        const canSendRepeat = deadline - nextRepeatAt >= KEY_HOLD_REPEAT_INTERVAL_MS;
        const targetWakeAt = canSendRepeat ? Math.min(nextRepeatAt, deadline) : deadline;
        const sleepMs = Math.max(0, targetWakeAt - now);
        if (sleepMs > 0) {
          await new Promise<void>((resolve) => {
            if (signal?.aborted) return resolve();
            const t = setTimeout(() => {
              signal?.removeEventListener("abort", onAbort);
              resolve();
            }, sleepMs);
            const onAbort = () => {
              clearTimeout(t);
              resolve();
            };
            signal?.addEventListener("abort", onAbort, { once: true });
          });
        }
        const afterSleep = Date.now();
        if (this.closed || signal?.aborted || afterSleep >= deadline) break;
        if (deadline - afterSleep < KEY_HOLD_REPEAT_INTERVAL_MS) {
          nextRepeatAt = deadline;
          continue;
        }
        for (const chord of repeatTargets) {
          if (this.closed || signal?.aborted || Date.now() >= deadline) break;
          await this.keyHalf("down", chord, activeModifiers, { autoRepeat: true, skipFocus: true });
        }
        nextRepeatAt = Math.max(nextRepeatAt + KEY_HOLD_REPEAT_INTERVAL_MS, Date.now() + KEY_HOLD_REPEAT_INTERVAL_MS);
      }
    } finally {
      for (let i = pressed.length - 1; i >= 0; i -= 1) {
        const chord = pressed[i]!;
        if (CdpSession.isModifierChord(chord)) {
          const idx = activeModifiers.lastIndexOf(chord);
          if (idx >= 0) activeModifiers.splice(idx, 1);
        }
        await this.keyHalf("up", chord, activeModifiers).catch(() => {});
      }
    }
  }

  /** Sends only the down or up half of a key chord (for `keyboard.down()` / `keyboard.up()`). */
  async keyHalf(
    kind: "down" | "up",
    chord: string,
    extraModifiers?: string[],
    opts?: { autoRepeat?: boolean; skipFocus?: boolean },
  ): Promise<void> {
    const normKey = chord.trim().toLowerCase();
    if (kind === "down" && !opts?.autoRepeat && !opts?.skipFocus) {
      await this.ensureInteractiveFocus().catch(() => false);
    }
    if (kind === "up") {
      this.heldKeys.delete(normKey);
    }
    const effectiveModifiers =
      extraModifiers !== undefined
        ? extraModifiers
        : kind === "down" && CdpSession.isModifierChord(chord)
          ? [...this.collectHeldModifierChords(), chord]
          : this.collectHeldModifierChords();
    const { def, modifiers, commands } = parseCdpKeyChord(chord, effectiveModifiers);
    const isAutoRepeat = kind === "down" && opts?.autoRepeat === true;
    await this.cdp(
      "Input.dispatchKeyEvent",
      kind === "up"
        ? {
            type: "keyUp",
            key: def.key,
            code: def.code,
            modifiers,
            windowsVirtualKeyCode: def.windowsVirtualKeyCode,
            nativeVirtualKeyCode: def.windowsVirtualKeyCode,
          }
        : buildCdpKeyDownPayload({
            def,
            modifiers,
            commands,
            isEditableFocus: this.lastFocusEditable,
            isAutoRepeat,
          }),
    );
    if (kind === "down" && !this.lastFocusEditable && !isAutoRepeat && def.key === "Enter" && modifiers === 0 && def.text) {
      await this.cdp("Input.dispatchKeyEvent", {
        type: "char",
        key: def.key,
        code: def.code,
        modifiers,
        text: def.text,
        unmodifiedText: def.text,
        windowsVirtualKeyCode: def.windowsVirtualKeyCode,
        nativeVirtualKeyCode: def.windowsVirtualKeyCode,
      });
    }
    if (kind === "down") {
      this.heldKeys.set(normKey, { chord: chord.trim(), modifiers: [...effectiveModifiers] });
    }
  }

  /** Presses or releases a mouse button at a point without the matching other half (`mouse.down()` / `mouse.up()`). */
  async mouseButton(kind: "down" | "up", x: number, y: number, button: "left" | "right" | "middle" = "left"): Promise<void> {
    const cx = Math.round(x);
    const cy = Math.round(y);
    this.lastMousePos = { x: cx, y: cy };
    if (kind === "up") {
      this.heldMouseButtons.delete(button);
    }
    await this.cdp("Input.dispatchMouseEvent", {
      type: kind === "down" ? "mousePressed" : "mouseReleased",
      x: cx,
      y: cy,
      button,
      buttons: kind === "down" ? (button === "left" ? 1 : button === "right" ? 2 : 4) : 0,
      clickCount: 1,
    });
    if (kind === "down") {
      this.heldMouseButtons.set(button, { x: cx, y: cy });
    }
  }

  async handleDialog(accept: boolean, promptText?: string): Promise<void> {
    await this.cdp("Page.handleJavaScriptDialog", {
      accept,
      ...(promptText !== undefined ? { promptText } : {}),
    });
    this.activeDialog = null;
  }

  private enqueueCapture<T>(task: () => Promise<T>): Promise<T> {
    const prev = this.captureQueue;
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.captureQueue = prev.then(
      () => next,
      () => next,
    );
    return prev
      .catch(() => {})
      .then(async () => {
        this.activeCapture = next;
        try {
          return await task();
        } finally {
          this.activeCapture = null;
          release();
        }
      });
  }

  async captureScreenshot(opts?: {
    format?: "png" | "jpeg";
    quality?: number;
    fullPage?: boolean;
    clip?: { x: number; y: number; width: number; height: number; scale?: number };
  }): Promise<string> {
    const format: "png" | "jpeg" = opts?.format === "jpeg" ? "jpeg" : "png";
    const quality =
      format === "jpeg"
        ? Math.min(95, Math.max(35, Math.round(typeof opts?.quality === "number" ? opts.quality : 78)))
        : undefined;
    const clipNorm = opts?.clip
      ? {
          x: opts.clip.x,
          y: opts.clip.y,
          width: opts.clip.width,
          height: opts.clip.height,
          scale: Math.max(0.1, Math.min(4, opts.clip.scale ?? 1)),
        }
      : undefined;
    // Coalesce concurrent in-flight captures ONLY when format, viewport, DPR, clip, and document/frame generation match identically.
    const coalesceKey = [
      format,
      quality ?? "",
      opts?.fullPage ? "1" : "0",
      clipNorm ? `${clipNorm.x},${clipNorm.y},${clipNorm.width},${clipNorm.height},${clipNorm.scale}` : "",
      `${this.viewportW}x${this.viewportH}@${this.viewportDpr}`,
      `g${this.docGeneration}:f${this.seq}`,
    ].join("|");
    const inflight = this.screenshotInflight.get(coalesceKey);
    if (inflight) return inflight;

    const run = this.enqueueCapture(async () => {
      this.screenshotActiveCount += 1;
      this.awaitingPostScreenshotViewportFrame = true;
      try {
        const r = await this.cdp(
          "Page.captureScreenshot",
          {
            format,
            ...(quality !== undefined ? { quality } : {}),
            fromSurface: true,
            ...(opts?.fullPage ? { captureBeyondViewport: true } : {}),
            ...(clipNorm ? { clip: clipNorm } : {}),
          },
          20_000,
        );
        if (typeof r?.data !== "string" || !r.data) throw new Error("截图失败：未返回图像数据");
        return r.data;
      } finally {
        this.screenshotActiveCount = Math.max(0, this.screenshotActiveCount - 1);
        this.lastScreenshotAt = Date.now();
      }
    }).finally(() => {
      if (this.screenshotInflight.get(coalesceKey) === run) {
        this.screenshotInflight.delete(coalesceKey);
      }
    });
    this.screenshotInflight.set(coalesceKey, run);
    return run;
  }

  async capturePng(opts?: { fullPage?: boolean; clip?: { x: number; y: number; width: number; height: number; scale?: number } }): Promise<string> {
    return this.captureScreenshot({ format: "png", ...opts });
  }

  async setFileInputFiles(selector: string, files: string[]): Promise<void> {
    const doc = await this.cdp("DOM.getDocument", { depth: -1, pierce: true });
    const rootId = Number(doc?.root?.nodeId ?? 0);
    if (!rootId) throw new Error("无法获取页面 DOM 根节点");
    const found = await this.cdp("DOM.querySelector", { nodeId: rootId, selector });
    const nodeId = Number(found?.nodeId ?? 0);
    if (!nodeId) throw new Error(`未找到文件上传控件：${selector}`);
    await this.cdp("DOM.setFileInputFiles", { nodeId, files });
  }

  /** Captures a compact JPEG thumbnail (`data:image/jpeg;base64,...`) suitable for Hub space preview cards. */
  async captureThumbnail(maxWidth = 560, quality = 54, timeoutMs = 4_000): Promise<string | null> {
    if (this.closed || !this.ws || this.ws.readyState !== WebSocket.OPEN) return null;
    const safeTimeout = Number.isFinite(timeoutMs) ? Math.max(400, timeoutMs) : 4_000;
    const deadline = Date.now() + safeTimeout;
    const safeMaxW = Number.isFinite(maxWidth) && maxWidth > 0 ? Math.min(1920, Math.max(64, Math.round(maxWidth))) : 560;
    const q = Number.isFinite(quality) ? Math.min(82, Math.max(35, Math.round(quality))) : 54;
    return this.enqueueCapture(async () => {
      if (this.closed || !this.ws || this.ws.readyState !== WebSocket.OPEN) return null;
      const remaining = deadline - Date.now();
      if (remaining < 150) return null;
      this.screenshotActiveCount += 1;
      this.awaitingPostScreenshotViewportFrame = true;
      try {
        const r = await this.cdp(
          "Page.captureScreenshot",
          {
            format: "jpeg",
            quality: q,
            fromSurface: true,
          },
          remaining,
        ).catch(() => {
          const left = deadline - Date.now();
          if (left < 200) return null;
          return this.cdp(
            "Page.captureScreenshot",
            {
              format: "jpeg",
              quality: q,
            },
            left,
          );
        });
        if (typeof r?.data === "string" && r.data) {
          const rawBuf = Buffer.from(r.data, "base64");
          const resized = downscaleJpegToFit(rawBuf, safeMaxW, 110_000, q);
          return `data:image/jpeg;base64,${resized.toString("base64")}`;
        }
      } catch {
        // ignore transient thumbnail errors
      } finally {
        this.screenshotActiveCount = Math.max(0, this.screenshotActiveCount - 1);
        this.lastScreenshotAt = Date.now();
      }
      return null;
    });
  }

  async setCookies(
    cookies: Array<{
      name: string;
      value: string;
      domain?: string;
      path?: string;
      url?: string;
      secure?: boolean;
      httpOnly?: boolean;
      sameSite?: "Strict" | "Lax" | "None";
      expires?: number;
      partitionKey?: {
        topLevelSite: string;
        hasCrossSiteAncestor?: boolean;
      };
    }>,
    opts?: { force?: boolean; profileDigestMap?: Map<string, string> },
  ): Promise<{ applied: number; rejected: number; domains: number; unchanged?: number; chunks?: number }> {
    const includeDiffMeta = opts !== undefined;
    if (!cookies.length) {
      return includeDiffMeta
        ? { applied: 0, rejected: 0, domains: 0, unchanged: 0, chunks: 0 }
        : { applied: 0, rejected: 0, domains: 0 };
    }

    type PreparedCookie = {
      payload: Record<string, unknown>;
      baseDomain: string;
      digestKey: string;
      digest: string;
    };

    const nowSec = Math.floor(Date.now() / 1000);
    const prepared: PreparedCookie[] = [];
    const appliedDomains = new Set<string>();
    let rejected = 0;
    let unchanged = 0;
    const digestMap = opts?.profileDigestMap ?? this.localCookieDigestMap;
    const forceFull = Boolean(opts?.force);

    for (const raw of cookies) {
      if (!raw || typeof raw.name !== "string" || !raw.name.trim() || typeof raw.value !== "string") {
        rejected += 1;
        continue;
      }
      const name = raw.name;
      const value = raw.value;

      // Handle expiration:
      // - `expires === 0` (e.g. WebKit/Chromium session sentinel) or omitted -> session cookie (omit `expires`).
      // - `expires > 0 && expires <= nowSec` -> already expired; skip without counting as applied.
      let expires: number | undefined;
      if (typeof raw.expires === "number" && Number.isFinite(raw.expires)) {
        if (raw.expires > 0) {
          if (raw.expires <= nowSec) {
            continue;
          }
          expires = raw.expires;
        }
      }

      const rawDomain = typeof raw.domain === "string" ? raw.domain.trim() : "";
      const rawUrl = typeof raw.url === "string" ? raw.url.trim() : "";
      if (!rawDomain && !rawUrl) {
        rejected += 1;
        continue;
      }

      let bareHost = "";
      let parsedUrl: URL | null = null;
      if (rawUrl) {
        try {
          parsedUrl = new URL(rawUrl);
        } catch {
          if (!rawDomain) {
            rejected += 1;
            continue;
          }
        }
      }
      if (rawDomain) {
        bareHost = rawDomain.replace(/^\.+/, "").toLowerCase();
      } else if (parsedUrl) {
        bareHost = parsedUrl.hostname.toLowerCase();
      }
      if (!bareHost) {
        rejected += 1;
        continue;
      }

      const isHostPrefix = name.startsWith("__Host-");
      const isSecurePrefix = name.startsWith("__Secure-");
      const secure = isHostPrefix || isSecurePrefix ? true : Boolean(raw.secure);
      const httpOnly = Boolean(raw.httpOnly);
      const rawPath = typeof raw.path === "string" && raw.path.length > 0 ? raw.path : "/";
      const path = isHostPrefix ? "/" : rawPath.startsWith("/") ? rawPath : `/${rawPath}`;

      // Chromium rejects `SameSite=None` without `Secure`; omit `sameSite` in that case.
      let sameSite: "Strict" | "Lax" | "None" | undefined;
      if (raw.sameSite === "Strict" || raw.sameSite === "Lax") {
        sameSite = raw.sameSite;
      } else if (raw.sameSite === "None" && secure) {
        sameSite = "None";
      }

      const payload: Record<string, unknown> = {
        name,
        value,
        path,
        secure,
        httpOnly,
      };

      if (isHostPrefix) {
        // RFC 6265bis `__Host-`: host-only (`url`, no `domain`), `secure: true`, `path: "/"`.
        const urlHost = parsedUrl?.host || bareHost;
        payload.url = `https://${urlHost}/`;
      } else if (rawDomain) {
        payload.domain = rawDomain;
      } else if (parsedUrl) {
        if (secure && parsedUrl.protocol === "http:") {
          parsedUrl.protocol = "https:";
        }
        payload.url = parsedUrl.toString();
      }

      if (sameSite) {
        payload.sameSite = sameSite;
      }
      if (expires !== undefined) {
        payload.expires = expires;
      }
      if (
        raw.partitionKey &&
        typeof raw.partitionKey.topLevelSite === "string" &&
        raw.partitionKey.topLevelSite.trim()
      ) {
        payload.partitionKey = {
          topLevelSite: raw.partitionKey.topLevelSite.trim(),
          hasCrossSiteAncestor: Boolean(raw.partitionKey.hasCrossSiteAncestor),
        };
      }

      const digestKey = computeCookieDigestKey({
        domain: typeof payload.domain === "string" ? payload.domain : undefined,
        url: typeof payload.url === "string" ? payload.url : undefined,
        path,
        name,
      });
      const digest = computeCookieContentDigest(payload);
      if (!forceFull && digestMap.get(digestKey) === digest) {
        unchanged += 1;
        appliedDomains.add(bareHost);
        continue;
      }

      prepared.push({ payload, baseDomain: bareHost, digestKey, digest });
    }

    if (!prepared.length) {
      return includeDiffMeta
        ? { applied: 0, rejected, domains: appliedDomains.size, unchanged, chunks: 0 }
        : { applied: unchanged, rejected, domains: appliedDomains.size };
    }

    const commitDigest = (item: PreparedCookie) => {
      digestMap.delete(item.digestKey);
      digestMap.set(item.digestKey, item.digest);
      while (digestMap.size > MAX_COOKIE_DIGEST_ENTRIES_PER_PROFILE) {
        const oldest = digestMap.keys().next().value;
        if (oldest === undefined) break;
        digestMap.delete(oldest);
      }
    };

    let applied = 0;
    let chunks = 0;
    const ctxParams = this.browserContextId ? { browserContextId: this.browserContextId } : {};

    const applyBatch = async (slice: PreparedCookie[]): Promise<void> => {
      if (!slice.length) return;
      try {
        await this.cdp(
          "Storage.setCookies",
          {
            cookies: slice.map((item) => item.payload),
            ...ctxParams,
          },
          slice.length > 1 ? 15_000 : 5_000,
        );
        chunks += 1;
        applied += slice.length;
        for (const item of slice) {
          appliedDomains.add(item.baseDomain);
          commitDigest(item);
        }
        return;
      } catch (err) {
        // Never fall back to `Network.setCookies`: it ignores `browserContextId` (breaking space isolation)
        // and silently drops invalid entries while returning `{}` (corrupting applied/rejected counts).
        if (slice.length > 1) {
          const mid = Math.ceil(slice.length / 2);
          await applyBatch(slice.slice(0, mid));
          await applyBatch(slice.slice(mid));
          return;
        }
        // Single cookie failed `Storage.setCookies`: only try `Network.setCookie` if there is no
        // isolated `browserContextId` AND the target reported `Storage.setCookies` itself unsupported.
        const msg = err instanceof Error ? err.message : String(err);
        if (!this.browserContextId && /wasn't found|not found|unsupported/i.test(msg)) {
          try {
            const res = await this.cdp("Network.setCookie", slice[0]!.payload, 5_000);
            if (res?.success === true) {
              chunks += 1;
              applied += 1;
              appliedDomains.add(slice[0]!.baseDomain);
              commitDigest(slice[0]!);
              return;
            }
          } catch {
            // fall through to rejected
          }
        }
        rejected += 1;
      }
    };

    for (let i = 0; i < prepared.length; i += COOKIE_SYNC_BATCH_CHUNK_SIZE) {
      await applyBatch(prepared.slice(i, i + COOKIE_SYNC_BATCH_CHUNK_SIZE));
    }
    return includeDiffMeta
      ? { applied, rejected, domains: appliedDomains.size, unchanged, chunks }
      : { applied: applied + unchanged, rejected, domains: appliedDomains.size };
  }

  async refreshNavState(): Promise<void> {
    try {
      const h = await this.cdp("Page.getNavigationHistory", {});
      const idx = Number(h?.currentIndex ?? 0);
      const entries = Array.isArray(h?.entries) ? h.entries : [];
      const cur = entries[idx];
      if (cur?.url && !String(cur.url).startsWith("chrome-error://") && cur.url !== "about:blank") {
        this.url = String(cur.url);
      }
      if (cur?.title && (!cur.url || !String(cur.url).startsWith("chrome-error://"))) {
        this.title = String(cur.title);
      }
      this.canGoBack = idx > 0;
      this.canGoForward = idx >= 0 && idx < entries.length - 1;
    } catch {
      // ignore
    }
  }

  private cdp(method: string, params: Record<string, unknown>, timeoutMs = CDP_DEFAULT_COMMAND_TIMEOUT_MS, budget?: Pick<HumanInputBudget, "signal" | "remainingMs">): Promise<any> {
    if (this.closed || !this.ws || this.ws.readyState !== WebSocket.OPEN) return Promise.reject(new Error("CDP 未连接"));
    const effectiveTimeoutMs = budget?.remainingMs ? budget.remainingMs() : timeoutMs;
    if (budget?.signal?.aborted || effectiveTimeoutMs <= 0) return Promise.reject(new HumanInputTimeoutError(`CDP ${method} 已超时取消`));
    if (method === "Input.dispatchMouseEvent" && this.activeCapture) {
      return this.activeCapture.then(() => {
        const afterMs = budget?.remainingMs ? budget.remainingMs() : timeoutMs;
        if (budget?.signal?.aborted || afterMs <= 0) return Promise.reject(new HumanInputTimeoutError(`CDP ${method} 已超时取消`));
        return this.cdp(method, params, afterMs, budget);
      });
    }
    const id = this.nextId++;
    const endIdleCmd = this.idleCtrl.beginCommand(method);
    return new Promise((resolve, reject) => {
      const cleanupAbort = () => { budget?.signal?.removeEventListener("abort", onAbort); endIdleCmd(); };
      const onAbort = () => { if (!this.pending.delete(id)) return; clearTimeout(timer); cleanupAbort(); reject(new HumanInputTimeoutError(`CDP ${method} 已超时取消`)); };
      const timer = setTimeout(() => { if (!this.pending.delete(id)) return; cleanupAbort(); reject(new Error(`CDP ${method} 超时`)); }, effectiveTimeoutMs);
      timer.unref?.();
      budget?.signal?.addEventListener("abort", onAbort, { once: true });
      this.pending.set(id, { resolve: (v) => { cleanupAbort(); resolve(v); }, reject: (e) => { cleanupAbort(); reject(e); }, timer });
      try {
        this.ws!.send(JSON.stringify({ id, method, params }));
      } catch (err) {
        this.pending.delete(id); clearTimeout(timer); cleanupAbort();
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  async setViewport(width: number, height: number, dpr = 1, opts?: { timeoutMs?: number }): Promise<void> {
    if (this.closed || !this.ws) return;
    if (this.managedExternally && !this.externalResizeHandler) return;
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return;
    const safeDprInput = Number.isFinite(dpr) && dpr > 0 ? dpr : this.viewportDpr || 1;
    const nextW = Math.min(3840, Math.max(320, Math.round(width)));
    const nextH = Math.min(2160, Math.max(240, Math.round(height)));
    const nextDpr = resolveEffectiveViewportDpr(safeDprInput, this.managedExternally, this.isSoftwareRenderer, this.backingScale);
    const resizeTimeoutMs = typeof opts?.timeoutMs === "number" && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? Math.round(opts.timeoutMs) : CDP_DEFAULT_COMMAND_TIMEOUT_MS;
    this.hasExplicitViewport = true;
    if (Math.abs(nextW - this.viewportW) <= VIEWPORT_RESIZE_HYSTERESIS_PX && Math.abs(nextH - this.viewportH) <= VIEWPORT_RESIZE_HYSTERESIS_PX && Math.abs(nextDpr - this.viewportDpr) < 0.01) return;
    const resizeGen = ++this.viewportResizeGen;
    this.viewportResizeInFlight = true;
    this.applyViewport(nextW, nextH, nextDpr);
    this.screencastConfigGen += 1;
    let resizeSucceeded = false;
    try {
      await this.enqueueCapture(async () => {
        if (this.closed || !this.ws) return;
        if (this.managedExternally && this.externalResizeHandler) {
          const ext = await withBoundedViewportFlush(() => this.externalResizeHandler!(nextW, nextH, nextDpr), resizeTimeoutMs);
          if (ext.completed && !ext.timedOut) resizeSucceeded = true;
        } else {
          if (this.windowBoundsHandler) await this.windowBoundsHandler(nextW, nextH).catch(() => {});
          await this.cdp("Emulation.setDeviceMetricsOverride", { width: nextW, height: nextH, deviceScaleFactor: nextDpr, mobile: false }, resizeTimeoutMs);
          resizeSucceeded = true;
        }
      }).catch(() => {});
    } finally {
      if (resizeGen === this.viewportResizeGen) this.viewportResizeInFlight = false;
      if (resizeSucceeded) {
        this.committedViewport = { width: nextW, height: nextH };
      } else if (resizeGen === this.viewportResizeGen && this.committedViewport) {
        this.viewportW = this.committedViewport.width;
        this.viewportH = this.committedViewport.height;
      }
    }
    if (!resizeSucceeded) return;
    if (this.screencastActive) {
      await this.cdp("Page.stopScreencast", {}).catch(() => {});
      await this.startScreencastNow();
    }
    void this.captureOnce(true).catch(() => {});
  }

  async updateScreencastConfig(opts: {
    maxWidth?: number;
    quality?: number;
    idle?: { maxWidth: number; quality: number };
  }): Promise<void> {
    if (this.closed) return;
    const rawQ = typeof opts.quality === "number" && Number.isFinite(opts.quality) ? opts.quality : this.screencastQuality;
    const rawW =
      typeof opts.maxWidth === "number" && Number.isFinite(opts.maxWidth) && opts.maxWidth > 0
        ? opts.maxWidth
        : this.screencastMaxW;
    const nextQ = Math.min(90, Math.max(40, Math.round(rawQ)));
    const nextW = Math.min(MAX_SCREENCAST_WIDTH, Math.max(640, Math.round(rawW)));
    const prevQ = this.screencastQuality;
    const prevW = this.screencastMaxW;
    const prevIdleQ = this.idleScreencast?.quality ?? prevQ;
    const prevIdleW = this.idleScreencast?.maxWidth ?? prevW;
    this.idleScreencast = opts.idle;
    const sharpen = (opts.idle?.quality ?? nextQ) > prevIdleQ || (opts.idle?.maxWidth ?? nextW) > prevIdleW;
    if (nextQ === prevQ && nextW === prevW && !sharpen) return;
    const nextEffective = this.screencastTarget(nextW);
    this.screencastQuality = nextQ;
    this.screencastMaxW = nextW;
    this.screencastConfigGen += 1;
    if (
      this.screencastActive &&
      (nextEffective.width !== this.activeScreencastW ||
        nextEffective.height !== this.activeScreencastH ||
        nextQ !== this.activeScreencastQ)
    ) {
      await this.cdp("Page.stopScreencast", {}).catch(() => {});
      await this.startScreencastNow();
    }
    if (sharpen && this.listeners.size > 0) {
      // Deferred idle settle sharpen (never synchronous captureScreenshot) so upgrading from PiP
      // to an expanded full tab sharpens static pages immediately without stalling live motion.
      this.scheduleIdleSharpFrame();
    }
  }

  async captureOnce(
    force = false,
    qualityOverride?: number,
    formatOverride: "jpeg" | "png" = "jpeg",
    scaleOverride?: number,
    idleSource?: PortalFramePayload | null,
  ): Promise<PortalFramePayload | null> {
    if (!force && this.latestFrame && Date.now() - this.latestFrame.at < 220) {
      return this.latestFrame;
    }
    const q = Math.min(92, Math.max(40, Math.round(qualityOverride ?? this.screencastQuality)));
    const wantPng = formatOverride === "png";
    const startConfigGen = this.screencastConfigGen;
    const startSeq = this.seq;
    const hadListeners = this.listeners.size > 0;
    const startListenerGen = this.listenerSessionGen;
    if (
      this.captureInflight &&
      this.captureInflightMeta &&
      this.captureInflightMeta.configGen === startConfigGen &&
      this.captureInflightMeta.listenerGen === startListenerGen &&
      this.captureInflightMeta.hadListeners === hadListeners &&
      this.captureInflightMeta.seq === startSeq &&
      this.captureInflightMeta.quality === q &&
      this.captureInflightMeta.format === formatOverride
    ) {
      return this.captureInflight;
    }
    const isScreenshotStale = () =>
      this.closed ||
      this.screencastConfigGen !== startConfigGen ||
      (hadListeners && (this.listeners.size === 0 || this.listenerSessionGen !== startListenerGen)) ||
      (idleSource !== undefined ? idleSource !== this.latestFrame : this.seq > startSeq);
    const safeScale =
      typeof scaleOverride === "number" && Number.isFinite(scaleOverride) && scaleOverride > 1
        ? Math.min(2, scaleOverride)
        : 1;
    const run = this.enqueueCapture(async () => {
      if (this.closed || !this.ws || this.ws.readyState !== WebSocket.OPEN || isScreenshotStale()) {
        return this.latestFrame;
      }
      this.screenshotActiveCount += 1;
      this.awaitingPostScreenshotViewportFrame = true;
      try {
        let mime: "image/jpeg" | "image/png" = wantPng ? "image/png" : "image/jpeg";
        let r: { data?: string } | undefined;
        try {
          if (wantPng) {
            const clip =
              safeScale > 1 && this.viewportW > 0 && this.viewportH > 0
                ? { x: 0, y: 0, width: this.viewportW, height: this.viewportH, scale: safeScale }
                : undefined;
            r = await this.cdp("Page.captureScreenshot", {
              format: "png",
              fromSurface: true,
              ...(clip ? { clip } : {}),
            })
              .catch(() => this.cdp("Page.captureScreenshot", { format: "png", fromSurface: true }))
              .catch(() => {
                mime = "image/jpeg";
                return this.cdp("Page.captureScreenshot", { format: "jpeg", quality: q });
              });
          } else {
            r = await this.cdp("Page.captureScreenshot", { format: "jpeg", quality: q, fromSurface: true }).catch(() =>
              this.cdp("Page.captureScreenshot", { format: "jpeg", quality: q }),
            );
          }
        } finally {
          this.screenshotActiveCount = Math.max(0, this.screenshotActiveCount - 1);
          this.lastScreenshotAt = Date.now();
        }
        // A newer live frame, config/quality change, or viewer unsubscribe/replacement supersedes this slow encode.
        if (isScreenshotStale()) return this.latestFrame;
        if (typeof r?.data === "string" && r.data) {
          const rawBytes = Buffer.from(r.data, "base64");
          const now = Date.now();
          if (
            this.transitionStartedAt > 0 &&
            shouldSuppressBlankTransitionFrame({
              url: this.url,
              byteLength: rawBytes.byteLength,
              width: this.viewportW,
              height: this.viewportH,
              loading: this.isLoading,
              hadPriorFrame: this.priorFramePresent || Boolean(this.latestFrame),
              transitionAgeMs: now - this.transitionStartedAt,
            })
          ) {
            this.suppressedBlankFrames += 1;
            return this.latestFrame;
          }
          const transitionTimedOut =
            this.transitionStartedAt > 0 && now - this.transitionStartedAt >= BLANK_TRANSITION_MAX_MS;
          const isAboutBlank = !this.url || this.url === "about:blank";
          if (this.transitionStartedAt > 0 && ((!this.isLoading && !isAboutBlank) || transitionTimedOut)) {
            this.transitionStartedAt = 0;
          }
          this.priorFramePresent = true;
          const frame: PortalFramePayload = {
            portalId: this.portalId,
            seq: ++this.seq,
            mime,
            data: r.data,
            rawBytes,
            byteLength: rawBytes.byteLength,
            width: this.viewportW,
            height: this.viewportH,
            url: this.url,
            title: this.title,
            canGoBack: this.canGoBack,
            canGoForward: this.canGoForward,
            ...(this.cursorOverlay
              ? {
                  cursorX: Math.min(1, Math.max(0, this.cursorOverlay.x / Math.max(1, this.viewportW))),
                  cursorY: Math.min(1, Math.max(0, this.cursorOverlay.y / Math.max(1, this.viewportH))),
                  // Cursor overlay lifecycle is owned deterministically by ownership (`setCursorOverlay(null)`
                  // on ownership exit / close), never dropped by a magic 5s timeout mid-thinking.
                  cursorVisible: true,
                }
              : {}),
            at: now,
          };
          this.emitFrame(frame);
          return frame;
        }
      } catch {
        // ignore
      }
      return this.latestFrame;
    }).finally(() => {
      if (this.captureInflight === run) {
        this.captureInflight = null;
        this.captureInflightMeta = null;
      }
    });
    this.captureInflight = run;
    this.captureInflightMeta = {
      promise: run,
      quality: q,
      format: formatOverride,
      configGen: startConfigGen,
      listenerGen: startListenerGen,
      hadListeners,
      seq: startSeq,
    };
    return run;
  }

  private flushPendingMove(): void {
    if (this.closed || this.moveInFlight || !this.pendingMove) return;
    const next = this.pendingMove;
    this.pendingMove = null;
    this.moveInFlight = true;
    this.lastMousePos = { x: next.x, y: next.y };
    void this.cdp(
      "Input.dispatchMouseEvent",
      { type: "mouseMoved", x: next.x, y: next.y, button: next.button },
      HUMAN_INPUT_CDP_TIMEOUT_MS,
    )
      .catch(() => {})
      .finally(() => {
        this.moveInFlight = false;
        if (!this.closed && this.pendingMove) this.flushPendingMove();
      });
  }

  /** Brings this Chromium page target to the foreground so backgrounded tabs accept clicks and render immediately. */
  async bringToFront(): Promise<void> {
    if (this.closed) return;
    await this.cdp("Page.bringToFront", {}).catch(() => {});
  }

  private flushPendingWheel(ready = false): void {
    if (this.closed || !this.pendingWheel || this.wheelInFlight >= MAX_WHEEL_IN_FLIGHT) return;
    if (this.wheelInFlight && !ready) {
      // Coalesce a synchronous trackpad burst, but do not serialize every
      // subsequent frame behind a renderer round trip.
      this.wheelFlush ??= setImmediate(() => {
        this.wheelFlush = null;
        this.flushPendingWheel(true);
      });
      return;
    }
    if (this.wheelFlush) clearImmediate(this.wheelFlush);
    this.wheelFlush = null;
    const next = this.pendingWheel;
    this.pendingWheel = null;
    this.wheelInFlight++;
    void this.wheelAt(next.x, next.y, next.deltaX, next.deltaY)
      .catch(() => {})
      .finally(() => {
        this.wheelInFlight--;
        this.flushPendingWheel(true);
      });
  }

  async dispatchInput(input: PortalInputAction): Promise<{ url?: string; title?: string }> {
    const { width: w, height: h } = resolveHumanInputViewport({
      hasExplicitViewport: this.hasExplicitViewport,
      viewportW: this.viewportW,
      viewportH: this.viewportH,
      viewportResizeInFlight: this.viewportResizeInFlight,
      committedViewport: this.committedViewport,
      latestFrame: this.latestFrame,
      fallbackW: VIEWPORT_W,
      fallbackH: VIEWPORT_H,
    });
    const clampXY = (nx: number, ny: number) => ({
      x: Math.round(Math.min(1, Math.max(0, nx)) * w),
      y: Math.round(Math.min(1, Math.max(0, ny)) * h),
    });

    if (input.type === "pointer") {
      if (!Number.isFinite(input.nx) || !Number.isFinite(input.ny)) return { url: this.url, title: this.title };
      const { x, y } = clampXY(input.nx, input.ny);
      const button = input.button ?? "left";
      if (input.action === "move" || input.action === "drag") {
        this.pendingMove = { x, y, button: input.action === "drag" ? button : "none" };
        this.flushPendingMove();
      } else {
        const kind = input.action === "down" ? "pointer_down" : input.action === "up" ? "pointer_up" : "pointer_click";
        await this.humanInputLane.enqueue({ kind, button, label: "Input.dispatchMouseEvent" }, async (budget) => {
          this.pendingMove = null;
          const buttonsMask = button === "right" ? 2 : button === "middle" ? 4 : 1;
          if (input.action === "down") {
            if (!this.lastMousePos || this.lastMousePos.x !== x || this.lastMousePos.y !== y) {
              await this.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "none" }, budget.remainingMs(), budget);
            }
            if (budget.signal.aborted || budget.remainingMs() <= 0) throw new HumanInputTimeoutError("CDP Input.dispatchMouseEvent 已超时取消");
            this.lastMousePos = { x, y };
            await this.cdp("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button, buttons: buttonsMask, clickCount: 1 }, budget.remainingMs(), budget);
            this.heldMouseButtons.set(button, { x, y });
          } else if (input.action === "up") {
            this.lastMousePos = { x, y };
            this.heldMouseButtons.delete(button);
            await this.cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button, buttons: 0, clickCount: 1 }, budget.remainingMs(), budget);
          } else {
            this.lastMousePos = { x, y };
            await this.clickPoint(x, y, { button, clickCount: input.action === "dblclick" ? 2 : 1, budget });
          }
        });
      }
    } else if (input.type === "wheel") {
      if (!Number.isFinite(input.nx) || !Number.isFinite(input.ny) || !Number.isFinite(input.deltaX) || !Number.isFinite(input.deltaY)) {
        return { url: this.url, title: this.title };
      }
      const { x, y } = clampXY(input.nx, input.ny);
      if (this.pendingWheel) {
        this.pendingWheel.x = x; this.pendingWheel.y = y;
        this.pendingWheel.deltaX += input.deltaX; this.pendingWheel.deltaY += input.deltaY;
      } else {
        this.pendingWheel = { x, y, deltaX: input.deltaX, deltaY: input.deltaY };
      }
      this.flushPendingWheel();
    } else if (input.type === "text") {
      if (input.text) {
        await this.humanInputLane.enqueue({ kind: "text", label: "Input.insertText" }, (budget) => this.insertText(input.text, budget.remainingMs(), budget));
      }
    } else if (input.type === "key") {
      await this.humanInputLane.enqueue({ kind: "key", label: "Input.dispatchKeyEvent" }, (budget) =>
        this.pressKey(input.key, input.modifiers ?? [], budget.remainingMs(), budget),
      );
    } else if (input.type === "navigate") {
      if (input.action === "reload") await this.reload();
      else if (input.action === "goto" && input.url) await this.navigateTo(input.url);
      else if (input.action === "back" || input.action === "forward") await this.goBackOrForward(input.action);
    } else if (input.type === "config") {
      await this.updateScreencastConfig({ maxWidth: input.maxWidth, quality: input.quality });
    } else if (input.type === "viewport") {
      await this.setViewport(input.width, input.height, input.dpr ?? 1);
    }
    return { url: this.url, title: this.title };
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.viewerAudioWs = null;
    this.latestFrame = null;
    this.networkEntries = [];
    this.networkById.clear();
    this.pageEvents = [];
    this.activeDialog = null;
    this.sharpenedJpeg = undefined;
    this.cursorOverlay = null;
    this.screencastActive = false;
    this.pendingMove = null;
    this.pendingWheel = null;
    this.heldKeys.clear();
    this.heldMouseButtons.clear();
    if (this.wheelFlush) clearImmediate(this.wheelFlush);
    this.wheelFlush = null;
    if (this.screencastStopTimer) {
      clearTimeout(this.screencastStopTimer);
      this.screencastStopTimer = null;
    }
    if (this.settleSharpTimer) {
      clearTimeout(this.settleSharpTimer);
      this.settleSharpTimer = null;
    }
    if (this.postLoadTimer) {
      clearTimeout(this.postLoadTimer);
      this.postLoadTimer = null;
    }
    const closeErr = new Error("浏览器已关闭");
    this.idleCtrl.dispose();
    this.humanInputLane.close(closeErr);
    // Notify error waiters FIRST so strict `waitForLoadState()` rejects instead of resolving via `loadResolvers`.
    for (const errCb of [...this.loadErrorWaiters]) errCb(closeErr);
    this.loadErrorWaiters.clear();
    for (const fn of [...this.loadResolvers]) fn();
    this.loadResolvers.clear();
    this.domContentResolvers.clear();
    this.inflightRequests.clear();
    this.inflightChangeListeners.clear();
    this.screenshotInflight.clear();
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(closeErr);
    }
    this.pending.clear();
    this.listeners.clear();
    for (const w of [...this.networkWatchers]) {
      w.onClose(closeErr);
    }
    this.networkWatchers.clear();
    this.networkChangeListeners.clear();
    this.eventTaps.clear();
    this.externalResizeHandler = null;
    try {
      this.ws?.close();
    } catch {
      // ignore
    }
    this.ws = null;
  }
}

export interface PopupTargetInfo {
  targetId: string;
  openerId?: string;
  browserContextId?: string;
  url: string;
  title: string;
}

/** Releases all held keyboard keys and mouse buttons on a CDP session if present (safe no-op on mocks/null). */
export async function releaseAllHeldInputs(
  session: Pick<CdpSession, "releaseAllHeldInputs"> | null | undefined,
): Promise<{ releasedKeys: string[]; releasedMouseButtons: Array<"left" | "right" | "middle"> }> {
  if (!session || typeof session.releaseAllHeldInputs !== "function") {
    return { releasedKeys: [], releasedMouseButtons: [] };
  }
  return session.releaseAllHeldInputs();
}

export class CdpBrowserPool {
  private sessions = new Map<string, CdpSession>();
  private sessionsByTargetId = new Map<string, CdpSession>();
  private profileRoot: string;
  private runtimeDir: string;
  private preferHeadlessShell: boolean;
  private readonly backingScale: 1 | 2;
  private browserProc: ChildProcess | null = null;
  private browserWs: WebSocket | null = null;
  private browserEventTaps = new Set<(method: string, params: any) => void>();

  /** Subscribe to browser-level CDP events (e.g. `Browser.downloadWillBegin`, `Browser.downloadProgress`). */
  onBrowserEvent(cb: (method: string, params: any) => void): () => void {
    this.browserEventTaps.add(cb);
    return () => this.browserEventTaps.delete(cb);
  }
  private browserHost: string | null = null;
  private browserBinPath: string | null = null;
  private attachedExternalCef = false;
  private cefControl: { controlPort: number; token: string } | null = null;
  private cefTabByPortal = new Map<string, { tabId: string; ownedByHostd: boolean }>();
  private browserPending = new Map<number, CdpPending>();
  private browserNextId = 1;
  private browserStarting: Promise<void> | null = null;
  private readonly idleSupervisor: CdpPoolIdleSupervisor;
  private prunedStale = false;
  private cachedBrowserUa: { cleanUa: string; userAgentMetadata: ChromiumClientHintsMetadata } | null = null;
  private standbySessions: CdpSession[] = [];
  private ephemeralStandbyPool: Array<{ browserContextId: string; session: CdpSession }> = [];
  private ephemeralStandbyWarming: Promise<void> | null = null;
  private ephemeralStandbyRefillTimer: NodeJS.Timeout | null = null;
  private standbyTargetIds = new Set<string>();
  private creatingPages = 0;
  private explicitTargets = new Set<string>();
  private viewerAudioTargets = new Map<string, ViewerAudioLease>();
  private deferredTargets = new Map<string, PopupTargetInfo>();
  private standbyWarming: Promise<void> | null = null;
  private standbyRefillTimer: NodeJS.Timeout | null = null;
  private readonly isPersistentRuntime: boolean;
  private popupListeners = new Set<(info: PopupTargetInfo) => void>();
  private destroyedListeners = new Set<(targetId: string) => void>();
  private cookieDigestsByScope = new Map<string, Map<string, string>>();

  /**
   * Returns a bounded per-profile SHA-256 cookie digest map so persistent spaces sharing a
   * Chromium profile skip redundant full cookie writes (`unchanged > 0`, `chunks === 0`), while
   * isolated ephemeral `browserContextId` spaces keep independent digest scopes.
   */
  getCookieDigestMap(scopeKey = "default"): Map<string, string> {
    const cleanKey = scopeKey.trim() || "default";
    let existing = this.cookieDigestsByScope.get(cleanKey);
    if (existing) {
      this.cookieDigestsByScope.delete(cleanKey);
      this.cookieDigestsByScope.set(cleanKey, existing);
      return existing;
    }
    existing = new Map<string, string>();
    this.cookieDigestsByScope.set(cleanKey, existing);
    while (this.cookieDigestsByScope.size > MAX_COOKIE_DIGEST_PROFILES) {
      const oldest = this.cookieDigestsByScope.keys().next().value;
      if (oldest === undefined) break;
      this.cookieDigestsByScope.delete(oldest);
    }
    return existing;
  }

  clearCookieDigestScope(scopeKey: string): void {
    const cleanKey = scopeKey.trim();
    if (cleanKey) this.cookieDigestsByScope.delete(cleanKey);
  }

  /** Clears all cached cookie SHA-256 digests (called on browser crash, shutdown, or relaunch so fresh processes always receive cookies). */
  clearAllCookieDigestScopes(): void {
    this.cookieDigestsByScope.clear();
  }

  constructor(
    profileRoot = join(stateDir(), "portal-chrome"),
    opts?: { preferHeadlessShell?: boolean; persistentProfile?: boolean; profileSubdir?: string; backingScale?: 1 | 2; idleShutdownMs?: number },
  ) {
    this.profileRoot = profileRoot;
    this.preferHeadlessShell = opts?.preferHeadlessShell !== false;
    this.backingScale = opts?.backingScale ?? 1;
    this.isPersistentRuntime = Boolean(opts?.persistentProfile || opts?.profileSubdir);
    this.runtimeDir = opts?.profileSubdir ? join(this.profileRoot, opts.profileSubdir) : opts?.persistentProfile ? join(this.profileRoot, "ai-profile") : join(this.profileRoot, `runtime-${process.pid}`);
    this.idleSupervisor = new CdpPoolIdleSupervisor({
      idleShutdownMs: opts?.idleShutdownMs ?? IDLE_SHUTDOWN_MS,
      readActivity: () => {
        const s = this.getRuntimeStats();
        return { hasRunningBrowser: s.portalBrowserAlive, attachedExternalCef: this.attachedExternalCef, totalViewers: s.portalActiveViewers, totalActiveCommands: s.portalActiveCommands };
      },
      onIdleShutdown: () => { this.closeAll(); },
    });
  }

  getRuntimeStats(): PortalRuntimeStats { return collectPortalRuntimeStats(this.sessions.values(), Boolean(this.browserProc && this.browserProc.exitCode === null && !this.browserProc.killed)); }
  private registerSession(portalId: string, session: CdpSession): void {
    this.sessions.set(portalId, session); this.sessionsByTargetId.set(session.targetId, session);
    session.setIdleActivityListener(() => this.idleSupervisor.reconcile()); session.armIdleIfUnused();
  }

  onPopupCreated(cb: (info: PopupTargetInfo) => void): () => void {
    this.popupListeners.add(cb);
    return () => this.popupListeners.delete(cb);
  }

  onTargetDestroyed(cb: (targetId: string) => void): () => void {
    this.destroyedListeners.add(cb);
    return () => this.destroyedListeners.delete(cb);
  }

  private hasExplicitChromeOverride(): boolean {
    const bin = brandEnv("CHROME_BIN");
    return Boolean(bin && existsSync(bin));
  }

  async hasBrowser(): Promise<boolean> {
    if (!this.hasExplicitChromeOverride() && (await discoverRunningCefCdpEndpoint())) return true;
    if (await findFullCodecChromiumBinary(process.platform, process.env)) return true;
    return Boolean(await findChromiumBinary(process.platform, process.env, { preferHeadlessShell: this.preferHeadlessShell }));
  }

  private async discoverBackendsCached(opts?: { needFallback?: boolean }): Promise<{
    explicitChromeBin: string | null;
    enginePreference: string;
    cefEndpoint: RunningCefEndpoint | null;
    fullCodecSystemBin: string | null;
    fallbackChromiumBin: string | null;
  }> {
    const explicitChromeBin = this.hasExplicitChromeOverride() ? brandEnv("CHROME_BIN")! : null;
    const enginePreference = brandEnv("BROWSER_ENGINE") ?? "auto";
    const key = `${process.platform}|${explicitChromeBin ?? ""}|${enginePreference}|${this.preferHeadlessShell ? "1" : "0"}`;
    const now = Date.now();
    if (
      binaryDiscoveryCache &&
      binaryDiscoveryCache.key === key &&
      binaryDiscoveryCache.expiresAt > now &&
      (!opts?.needFallback || binaryDiscoveryCache.fallbackChromiumBin !== null || binaryDiscoveryCache.fullCodecSystemBin !== null)
    ) {
      return {
        explicitChromeBin,
        enginePreference,
        cefEndpoint: binaryDiscoveryCache.cefEndpoint,
        fullCodecSystemBin: binaryDiscoveryCache.fullCodecSystemBin,
        fallbackChromiumBin: binaryDiscoveryCache.fallbackChromiumBin,
      };
    }

    const [cefEndpoint, fullCodecSystemBin] = explicitChromeBin
      ? [null, null]
      : await Promise.all([
          discoverRunningCefCdpEndpoint(),
          findFullCodecChromiumBinary(process.platform, process.env),
        ]);
    let fallbackChromiumBin: string | null = null;
    const preliminary = selectCdpBrowserBackend({
      explicitChromeBin,
      enginePreference,
      cefEndpoint,
      fullCodecSystemBin,
      fallbackChromiumBin: null,
    });
    if (
      opts?.needFallback ||
      !preliminary ||
      (enginePreference.trim().toLowerCase() === "system" && preliminary.kind === "cef")
    ) {
      fallbackChromiumBin = await findChromiumBinary(process.platform, process.env, {
        preferHeadlessShell: this.preferHeadlessShell,
      });
    }
    binaryDiscoveryCache = {
      key,
      expiresAt: now + BINARY_DISCOVERY_TTL_MS,
      cefEndpoint,
      fullCodecSystemBin,
      fallbackChromiumBin,
    };
    return {
      explicitChromeBin,
      enginePreference,
      cefEndpoint,
      fullCodecSystemBin,
      fallbackChromiumBin,
    };
  }

  async resolveBinaryInfo(): Promise<{ bin: string | null; isHeadlessShell: boolean; profileDir: string }> {
    const disc = await this.discoverBackendsCached();
    const backend = selectCdpBrowserBackend({
      explicitChromeBin: disc.explicitChromeBin,
      enginePreference: disc.enginePreference,
      cefEndpoint: disc.cefEndpoint,
      fullCodecSystemBin: disc.fullCodecSystemBin,
      fallbackChromiumBin:
        disc.fallbackChromiumBin ??
        (this.browserBinPath && !/herdr-pocket-cef/i.test(this.browserBinPath) ? this.browserBinPath : null),
    });
    if (backend?.kind === "cef") {
      return {
        bin: `herdr-pocket-cef (${backend.endpoint.cefVersion ?? "158"})`,
        isHeadlessShell: false,
        profileDir: backend.endpoint.profileDir || this.runtimeDir,
      };
    }
    const bin = backend?.bin ?? this.browserBinPath ?? null;
    return {
      bin,
      isHeadlessShell: Boolean(bin && /headless[_-]?shell/i.test(bin)),
      profileDir: this.runtimeDir,
    };
  }

  get(portalId: string): CdpSession | undefined {
    const s = this.sessions.get(portalId);
    return s && !s.closed ? s : undefined;
  }

  getByTargetId(targetId: string): CdpSession | undefined {
    const s = this.sessionsByTargetId.get(targetId);
    return s && !s.closed ? s : undefined;
  }

  private pruneStaleRuntimeDirs(): void {
    if (this.prunedStale) return;
    this.prunedStale = true;
    if (!existsSync(this.profileRoot)) return;
    try {
      for (const entry of readdirSync(this.profileRoot)) {
        const m = /^runtime-(\d+)$/.exec(entry);
        if (!m?.[1]) continue;
        const pid = Number(m[1]);
        if (!pid || pid === process.pid) continue;
        let alive = false;
        try {
          process.kill(pid, 0);
          alive = true;
        } catch (err) {
          alive = (err as { code?: string })?.code === "EPERM";
        }
        if (!alive) {
          rmSync(join(this.profileRoot, entry), { recursive: true, force: true });
        }
      }
      // Clean stale Chrome singleton locks in persistent profile when no browserProc is alive.
      for (const lockName of ["SingletonLock", "SingletonCookie", "SingletonSocket", "DevToolsActivePort"]) {
        const p = join(this.runtimeDir, lockName);
        if (existsSync(p) && !this.browserProc) {
          rmSync(p, { force: true });
        }
      }
    } catch {
      // ignore cleanup errors
    }
  }

  async browserCdp(method: string, params: Record<string, unknown> = {}): Promise<any> {
    await this.ensureSharedBrowser();
    return this.browserCdpRaw(method, params);
  }

  /** Chrome can announce a target before replying to createTarget. Resolve by ID, never by URL. */
  private async createPageTarget(options: Record<string, unknown>): Promise<{ targetId?: string }> {
    this.creatingPages++;
    try {
      const result = await this.browserCdpRaw("Target.createTarget", options);
      if (result?.targetId) {
        this.explicitTargets.add(result.targetId);
        this.deferredTargets.delete(result.targetId);
      }
      return result;
    } finally {
      if (--this.creatingPages === 0) {
        for (const [id, popup] of this.deferredTargets) {
          this.deferredTargets.delete(id);
          if (!this.sessionsByTargetId.has(id)) for (const cb of this.popupListeners) cb(popup);
        }
      }
    }
  }

  private browserCdpRaw(method: string, params: Record<string, unknown> = {}): Promise<any> {
    if (!this.browserWs || this.browserWs.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error("远端浏览器通道未连接"));
    }
    const id = this.browserNextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.browserPending.delete(id);
        reject(new Error(`Browser CDP ${method} 超时`));
      }, 10_000);
      timer.unref?.();
      this.browserPending.set(id, { resolve, reject, timer });
      try {
        this.browserWs!.send(JSON.stringify({ id, method, params }));
      } catch (err) {
        this.browserPending.delete(id);
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private disposeStandbySessions(closeRemoteTargets = true): void {
    if (this.standbyRefillTimer) {
      clearTimeout(this.standbyRefillTimer);
      this.standbyRefillTimer = null;
    }
    if (this.ephemeralStandbyRefillTimer) {
      clearTimeout(this.ephemeralStandbyRefillTimer);
      this.ephemeralStandbyRefillTimer = null;
    }
    const list = this.standbySessions.splice(0);
    for (const s of list) {
      this.standbyTargetIds.delete(s.targetId);
      s.close();
      if (closeRemoteTargets) {
        void this.browserCdpRaw("Target.closeTarget", { targetId: s.targetId }).catch(() => {});
      }
    }
    const ephList = this.ephemeralStandbyPool.splice(0);
    for (const item of ephList) {
      this.standbyTargetIds.delete(item.session.targetId);
      item.session.close();
      if (closeRemoteTargets) {
        void this.browserCdpRaw("Target.closeTarget", { targetId: item.session.targetId }).catch(() => {});
        void this.browserCdpRaw("Target.disposeBrowserContext", { browserContextId: item.browserContextId }).catch(() => {});
      }
    }
    this.standbyTargetIds.clear();
  }

  private cleanupSharedBrowser(killProc = true): void {
    this.idleSupervisor.cancel();
    this.disposeStandbySessions(false);
    this.clearAllCookieDigestScopes();
    this.explicitTargets.clear();
    this.viewerAudioTargets.clear();
    this.deferredTargets.clear();
    this.cachedBrowserUa = null;
    for (const p of this.browserPending.values()) {
      clearTimeout(p.timer);
      p.reject(new Error("浏览器已关闭"));
    }
    this.browserPending.clear();
    for (const s of this.sessions.values()) {
      s.close();
    }
    this.sessions.clear();
    this.sessionsByTargetId.clear();
    try {
      this.browserWs?.close();
    } catch {
      // ignore
    }
    this.browserWs = null;
    this.browserHost = null;
    this.attachedExternalCef = false;
    this.cefControl = null;
    this.cefTabByPortal.clear();
    const proc = this.browserProc;
    this.browserProc = null;
    if (proc) {
      try {
        proc.stderr?.removeAllListeners("data");
        proc.stderr?.removeAllListeners();
        proc.stderr?.destroy();
        proc.stdout?.removeAllListeners();
        proc.stdout?.destroy();
        proc.unref?.();
      } catch {
        // ignore
      }
      if (killProc) {
        if (process.platform === "win32" && typeof proc.pid === "number" && proc.pid > 0) {
          // On Windows, proc.kill("SIGTERM") only terminates the top-level chrome.exe and can leave
          // crashpad/GPU children holding user-data-dir locks. Fire a detached tree kill in parallel.
          try {
            const killer = spawn("taskkill", ["/T", "/F", "/PID", String(proc.pid)], {
              stdio: "ignore",
              windowsHide: true,
              detached: true,
            });
            killer.on("error", () => {});
            killer.unref();
          } catch {
            // ignore best-effort taskkill errors
          }
        }
        try {
          proc.kill("SIGTERM");
        } catch {
          // ignore
        }
      }
    }
  }

  private async ensureSharedBrowser(): Promise<void> {
    this.idleSupervisor.cancel();
    if (
      (this.attachedExternalCef || (this.browserProc && this.browserProc.exitCode === null && !this.browserProc.killed)) &&
      this.browserWs?.readyState === WebSocket.OPEN &&
      this.browserHost
    ) {
      return;
    }
    if (this.browserStarting) return this.browserStarting;

    const startPromise = (async () => {
      this.cleanupSharedBrowser(true);

      // Codec-aware backend selection (cached with short TTL to eliminate repeated 700ms probes).
      const explicitChromeBin = this.hasExplicitChromeOverride() ? brandEnv("CHROME_BIN")! : null;
      const enginePreference = brandEnv("BROWSER_ENGINE") ?? "auto";
      const cacheKey = `${process.platform}|${explicitChromeBin ?? ""}|${enginePreference}|${this.preferHeadlessShell ? "1" : "0"}`;
      const now = Date.now();
      let cefEndpoint: RunningCefEndpoint | null;
      let fullCodecSystemBin: string | null;
      let fallbackChromiumBin: string | null;
      if (binaryDiscoveryCache && binaryDiscoveryCache.key === cacheKey && binaryDiscoveryCache.expiresAt > now) {
        cefEndpoint = binaryDiscoveryCache.cefEndpoint;
        fullCodecSystemBin = binaryDiscoveryCache.fullCodecSystemBin;
        fallbackChromiumBin = binaryDiscoveryCache.fallbackChromiumBin;
      } else {
        [cefEndpoint, fullCodecSystemBin] = explicitChromeBin
          ? [null, null]
          : await Promise.all([
              discoverRunningCefCdpEndpoint(),
              findFullCodecChromiumBinary(process.platform, process.env),
            ]);
        fallbackChromiumBin = null;
        const preliminary = selectCdpBrowserBackend({
          explicitChromeBin,
          enginePreference,
          cefEndpoint,
          fullCodecSystemBin,
          fallbackChromiumBin: null,
        });
        if (!preliminary || (enginePreference.trim().toLowerCase() === "system" && preliminary.kind === "cef")) {
          fallbackChromiumBin = await findChromiumBinary(process.platform, process.env, {
            preferHeadlessShell: this.preferHeadlessShell,
          });
        }
        binaryDiscoveryCache = {
          key: cacheKey,
          expiresAt: now + BINARY_DISCOVERY_TTL_MS,
          cefEndpoint,
          fullCodecSystemBin,
          fallbackChromiumBin,
        };
      }
      const backend = selectCdpBrowserBackend({
        explicitChromeBin,
        enginePreference,
        cefEndpoint,
        fullCodecSystemBin,
        fallbackChromiumBin,
      });
      if (!backend) {
        clearBinaryDiscoveryCache();
        throw new Error("未检测到 CEF 浏览器插件或本机 Chrome / Chromium / Edge");
      }

      let wsEndpoint: string;
      if (backend.kind === "cef") {
        const cef = backend.endpoint;
        this.attachedExternalCef = true;
        this.cefControl = { controlPort: cef.controlPort, token: cef.token };
        this.browserProc = null;
        this.browserBinPath = `herdr-pocket-cef (${cef.cefVersion ?? "158"})`;
        wsEndpoint = cef.wsEndpoint;
      } else {
        const bin = backend.bin;
        this.browserBinPath = bin;
        const isHeadlessShell = /headless[_-]?shell/i.test(bin);
        const needsNoSandbox =
          process.platform === "linux" ||
          (typeof process.getuid === "function" && process.getuid() === 0) ||
          existsSync("/.dockerenv");

        this.pruneStaleRuntimeDirs();
        mkdirSync(this.runtimeDir, { recursive: true });
        // Do not hardcode a stale `--user-agent` at spawn time; `Browser.getVersion` supplies the
        // true running Chromium version and `Emulation.setUserAgentOverride` strips `HeadlessChrome/`
        // strictly before navigation.
        const args = buildChromiumLaunchArgs({
          isHeadlessShell,
          runtimeDir: this.runtimeDir,
          viewportW: VIEWPORT_W,
          viewportH: VIEWPORT_H,
          needsNoSandbox,
          headed: false,
          backingScale: this.backingScale,
          muteAudio: brandEnv("BROWSER_UNMUTE") !== "1",
        });
        const proc = /\.[mc]?js$/i.test(bin)
          ? spawn(process.execPath, [bin, ...args], { stdio: ["ignore", "ignore", "pipe"], windowsHide: true })
          : spawn(bin, args, { stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
        this.browserProc = proc;

        wsEndpoint = await new Promise<string>((resolve, reject) => {
          let settled = false;
          let buf = "";
          const detachProcPipes = () => {
            try {
              const cp = proc as ChildProcess;
              cp.stderr?.removeAllListeners("data");
              cp.stderr?.removeAllListeners();
              cp.stderr?.destroy();
              cp.stdout?.removeAllListeners();
              cp.stdout?.destroy();
              cp.unref?.();
            } catch {
              // ignore
            }
          };
          const timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            detachProcPipes();
            reject(new Error("启动内置远端浏览器超时"));
          }, 18_000);
          timer.unref?.();

          proc.once("exit", (code) => {
            if (this.browserProc === proc) {
              this.cleanupSharedBrowser(false);
            }
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            detachProcPipes();
            reject(new Error(`远端浏览器提前退出 (${code ?? "null"})`));
          });

          proc.once("error", (err) => {
            if (this.browserProc === proc) {
              this.cleanupSharedBrowser(false);
            }
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            detachProcPipes();
            reject(err);
          });

          proc.stderr?.on("data", (chunk: Buffer) => {
            buf += chunk.toString("utf8");
            const m = /DevTools listening on (ws:\/\/[^\s]+)/i.exec(buf);
            if (m?.[1] && !settled) {
              settled = true;
              clearTimeout(timer);
              detachProcPipes();
              resolve(m[1]);
            }
          });
        });
      }

      const browserUrl = new URL(wsEndpoint);
      this.browserHost = browserUrl.host;
      const bws = new WebSocket(wsEndpoint);
      this.browserWs = bws;
      await new Promise<void>((resolve, reject) => {
        bws.once("open", () => resolve());
        bws.once("error", reject);
      });

      bws.on("message", (raw) => {
        this.handleBrowserWsMessage(raw);
      });

      bws.on("close", () => {
        if (this.browserWs === bws) {
          this.cleanupSharedBrowser(true);
        }
      });

      await Promise.all([
        this.browserCdpRaw("Target.setDiscoverTargets", { discover: true }).catch(() => {}),
        this.browserCdpRaw("Browser.getVersion", {})
          .then((ver) => {
            this.cachedBrowserUa = resolveUaFromBrowserVersion(ver as { userAgent?: unknown; product?: unknown }, process.platform);
          })
          .catch(() => {}),
      ]);
    })()
      .catch((err) => {
        clearBinaryDiscoveryCache();
        this.cleanupSharedBrowser(true);
        throw err;
      })
      .finally(() => {
        if (this.browserStarting === startPromise) {
          this.browserStarting = null;
        }
      });

    this.browserStarting = startPromise;
    return startPromise;
  }

  private handleBrowserWsMessage(raw: unknown): void {
    let msg: any;
    try {
      msg = JSON.parse(String(raw));
    } catch {
      return;
    }
    if (typeof msg.id === "number") {
      const p = this.browserPending.get(msg.id);
      if (!p) return;
      this.browserPending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.error) p.reject(new Error(msg.error.message || "Browser CDP error"));
      else p.resolve(msg.result);
      return;
    }
    if (typeof msg.method === "string") {
      for (const tap of this.browserEventTaps) {
        try {
          tap(msg.method, msg.params);
        } catch {
          // listeners must never break the shared browser channel
        }
      }
    }
    if (msg.method === "Target.targetCreated") {
      const ti = msg.params?.targetInfo;
      if (
        ti?.type === "page" &&
        typeof ti.targetId === "string" &&
        !this.sessionsByTargetId.has(ti.targetId) &&
        !this.standbyTargetIds.has(ti.targetId)
      ) {
        if (this.explicitTargets.has(ti.targetId)) return;
        if (ti.openerId || ti.browserContextId) {
          const popup: PopupTargetInfo = {
            targetId: ti.targetId,
            ...(typeof ti.openerId === "string" ? { openerId: ti.openerId } : {}),
            ...(typeof ti.browserContextId === "string" ? { browserContextId: ti.browserContextId } : {}),
            url: typeof ti.url === "string" ? ti.url : "about:blank",
            title: typeof ti.title === "string" ? ti.title : "",
          };
          if (this.creatingPages && !popup.openerId) this.deferredTargets.set(popup.targetId, popup);
          else for (const cb of this.popupListeners) cb(popup);
        }
      }
    } else if (msg.method === "Target.attachedToTarget" || msg.method === "Target.targetCrashed") {
      this.viewerAudioTargets.delete(msg.params?.targetInfo?.targetId ?? msg.params?.targetId);
    } else if (msg.method === "Target.targetDestroyed") {
      const tid = typeof msg.params?.targetId === "string" ? msg.params.targetId : "";
      if (tid) {
        this.explicitTargets.delete(tid);
        this.viewerAudioTargets.delete(tid);
        this.deferredTargets.delete(tid);
        if (this.standbyTargetIds.delete(tid)) {
          this.standbySessions = this.standbySessions.filter((s) => {
            if (s.targetId === tid) {
              s.close();
              return false;
            }
            return true;
          });
        }
        const s = this.sessionsByTargetId.get(tid);
        if (s) {
          this.sessionsByTargetId.delete(tid);
          this.sessions.delete(s.portalId);
          s.close();
        }
        for (const cb of this.destroyedListeners) cb(tid);
      }
    }
  }

  private async resolvePageWsUrl(targetId: string): Promise<string> {
    if (!this.browserHost) throw new Error("远端浏览器未就绪");
    const directUrl = `ws://${this.browserHost}/devtools/page/${targetId}`;
    const listUrl = `http://${this.browserHost}/json/list`;
    for (let i = 0; i < 8; i += 1) {
      try {
        const res = await fetch(listUrl, { signal: AbortSignal.timeout(1500) });
        const targets = (await res.json()) as Array<{ id?: string; type?: string; webSocketDebuggerUrl?: string }>;
        const match = targets.find((t) => t.id === targetId && t.webSocketDebuggerUrl);
        if (match?.webSocketDebuggerUrl) return match.webSocketDebuggerUrl;
      } catch {
        // retry shortly
      }
      await new Promise((r) => setTimeout(r, 80));
    }
    return directUrl;
  }

  async createBrowserContext(): Promise<string | undefined> {
    await this.ensureSharedBrowser();
    try {
      const res = (await this.browserCdpRaw("Target.createBrowserContext", {})) as { browserContextId?: string };
      return res?.browserContextId;
    } catch {
      return undefined;
    }
  }

  async disposeBrowserContext(browserContextId: string): Promise<void> {
    this.clearCookieDigestScope(browserContextId);
    this.clearCookieDigestScope(`ephemeral:${browserContextId}`);
    if (!this.browserWs || this.browserWs.readyState !== WebSocket.OPEN) return;
    await this.browserCdpRaw("Target.disposeBrowserContext", { browserContextId }).catch(() => {});
  }

  private async syncTargetWindowBounds(targetId: string, width: number, height: number): Promise<void> {
    if (!this.browserWs || this.browserWs.readyState !== WebSocket.OPEN) return;
    const win = (await this.browserCdpRaw("Browser.getWindowForTarget", { targetId }).catch(() => null)) as
      | { windowId?: number }
      | null;
    if (typeof win?.windowId !== "number") return;
    await this.browserCdpRaw("Browser.setWindowBounds", {
      windowId: win.windowId,
      bounds: { width, height, windowState: "normal" },
    }).catch(() => {});
  }

  private async connectSessionFast(
    session: CdpSession,
    targetId: string,
    opts: Parameters<CdpSession["connect"]>[1],
  ): Promise<void> {
    const defaultMute = this.browserProc
      ? this.browserProc.spawnargs?.includes("--mute-audio") === true
      : brandEnv("BROWSER_UNMUTE") !== "1";
    const connectOpts = {
      ...opts,
      // Use the actual launch policy for managed Chromium and default-mute external CEF unless explicitly unmuted.
      muteAudio: opts?.muteAudio ?? defaultMute,
      precomputedUa: this.cachedBrowserUa,
      onResolvedUa: (ua: { cleanUa: string; userAgentMetadata: ChromiumClientHintsMetadata }) => {
        this.cachedBrowserUa = ua;
      },
    };
    // Direct page WS eliminates the 80–640ms HTTP `/json/list` polling loop on standard Chromium targets.
    if (this.browserHost && !this.attachedExternalCef) {
      const directUrl = `ws://${this.browserHost}/devtools/page/${targetId}`;
      try {
        await session.connect(directUrl, connectOpts);
        return;
      } catch {
        // Fall back to `/json/list` lookup only if direct WS was rejected.
      }
    }
    // A fallback endpoint is not the verified direct page connection.
    if (connectOpts.viewerAudio) {
      connectOpts.viewerAudio.revoke();
      connectOpts.viewerAudio = undefined;
      connectOpts.muteAudio = true;
    }
    const pageWsUrl = await this.resolvePageWsUrl(targetId);
    await session.connect(pageWsUrl, connectOpts);
  }

  /**
   * Pre-warms 1 connected `about:blank` page session in the persistent default context so the
   * next `open()` claims it in milliseconds without paying target creation + CDP init latency.
   * Standby targets are tracked in `standbyTargetIds` and never leak into popups or space lists.
   */
  async warmupStandbyPage(): Promise<void> {
    if (this.attachedExternalCef) return;
    if (this.standbySessions.some((s) => !s.closed)) return;
    if (this.standbyWarming) return this.standbyWarming;
    if (!this.browserWs || this.browserWs.readyState !== WebSocket.OPEN || !this.browserHost) {
      return;
    }
    const task = (async () => {
      let targetId: string | undefined;
      try {
        const created = (await this.createPageTarget({
          url: "about:blank",
        })) as { targetId?: string };
        targetId = created?.targetId;
        if (!targetId) return;
        this.standbyTargetIds.add(targetId);
        const isSoftware = Boolean(this.browserBinPath && /headless[_-]?shell/i.test(this.browserBinPath));
        const session = new CdpSession(
          `__standby__-${targetId}`, targetId, "about:blank", undefined, isSoftware, undefined, this.backingScale,
        );
        try {
          await this.connectSessionFast(session, targetId, {
            skipInitialNavigate: true,
            windowBoundsResize: (w, h) => this.syncTargetWindowBounds(targetId!, w, h),
          });
          if (!this.browserWs || this.browserWs.readyState !== WebSocket.OPEN || session.closed) {
            this.standbyTargetIds.delete(targetId);
            session.close();
            void this.browserCdpRaw("Target.closeTarget", { targetId }).catch(() => {});
            return;
          }
          this.standbySessions.push(session);
        } catch {
          this.standbyTargetIds.delete(targetId);
          session.close();
          void this.browserCdpRaw("Target.closeTarget", { targetId }).catch(() => {});
        }
      } catch {
        if (targetId) this.standbyTargetIds.delete(targetId);
      }
    })().finally(() => {
      if (this.standbyWarming === task) this.standbyWarming = null;
    });
    this.standbyWarming = task;
    return task;
  }

  /** Schedules a debounced background refill of the 1-page warm standby pool. */
  scheduleStandbyRefill(delayMs = 200): void {
    if (this.attachedExternalCef || this.standbyRefillTimer) return;
    if (this.standbySessions.some((s) => !s.closed)) return;
    this.standbyRefillTimer = setTimeout(() => {
      this.standbyRefillTimer = null;
      void this.warmupStandbyPage().catch(() => {});
    }, delayMs);
    this.standbyRefillTimer.unref?.();
  }

  /**
   * Pre-warms strictly unused anonymous isolated BrowserContext+Target pairs (up to `MAX_WARM_ANONYMOUS_CONTEXTS`)
   * so ephemeral `taskSpace()` creation claims a fresh context in milliseconds without ever recycling dirty pages.
   */
  async warmupEphemeralStandby(): Promise<void> {
    if (this.attachedExternalCef) return;
    const liveCount = this.ephemeralStandbyPool.filter((e) => !e.session.closed).length;
    if (liveCount >= MAX_WARM_ANONYMOUS_CONTEXTS) return;
    if (this.ephemeralStandbyWarming) return this.ephemeralStandbyWarming;
    if (!this.browserWs || this.browserWs.readyState !== WebSocket.OPEN || !this.browserHost) return;

    const task = (async () => {
      let ctxId: string | undefined;
      let targetId: string | undefined;
      try {
        const ctxRes = (await this.browserCdpRaw("Target.createBrowserContext", {
          disposeOnDetach: true,
        })) as { browserContextId?: string };
        ctxId = ctxRes?.browserContextId;
        if (!ctxId) return;
        const created = (await this.createPageTarget({
          url: "about:blank",
          browserContextId: ctxId,
        })) as { targetId?: string };
        targetId = created?.targetId;
        if (!targetId) {
          void this.browserCdpRaw("Target.disposeBrowserContext", { browserContextId: ctxId }).catch(() => {});
          return;
        }
        this.standbyTargetIds.add(targetId);
        const isSoftware = Boolean(this.browserBinPath && /headless[_-]?shell/i.test(this.browserBinPath));
        const session = new CdpSession(
          `__ephemeral_standby__-${targetId}`, targetId, "about:blank", ctxId, isSoftware, undefined, this.backingScale,
        );
        try {
          await this.connectSessionFast(session, targetId, {
            skipInitialNavigate: true,
            windowBoundsResize: (w, h) => this.syncTargetWindowBounds(targetId!, w, h),
          });
          if (!this.browserWs || this.browserWs.readyState !== WebSocket.OPEN || session.closed) {
            this.standbyTargetIds.delete(targetId);
            session.close();
            void this.browserCdpRaw("Target.closeTarget", { targetId }).catch(() => {});
            void this.browserCdpRaw("Target.disposeBrowserContext", { browserContextId: ctxId }).catch(() => {});
            return;
          }
          this.ephemeralStandbyPool.push({ browserContextId: ctxId, session });
        } catch {
          this.standbyTargetIds.delete(targetId);
          session.close();
          void this.browserCdpRaw("Target.closeTarget", { targetId }).catch(() => {});
          void this.browserCdpRaw("Target.disposeBrowserContext", { browserContextId: ctxId }).catch(() => {});
        }
      } catch {
        if (targetId) this.standbyTargetIds.delete(targetId);
        if (ctxId) void this.browserCdpRaw("Target.disposeBrowserContext", { browserContextId: ctxId }).catch(() => {});
      }
    })().finally(() => {
      if (this.ephemeralStandbyWarming === task) this.ephemeralStandbyWarming = null;
    });
    this.ephemeralStandbyWarming = task;
    return task;
  }

  /** Schedules a debounced background refill of the unused-only anonymous blank context warm pool. */
  scheduleEphemeralStandbyRefill(delayMs = 250): void {
    if (this.attachedExternalCef || this.ephemeralStandbyRefillTimer) return;
    if (this.ephemeralStandbyPool.filter((e) => !e.session.closed).length >= MAX_WARM_ANONYMOUS_CONTEXTS) return;
    this.ephemeralStandbyRefillTimer = setTimeout(() => {
      this.ephemeralStandbyRefillTimer = null;
      void this.warmupEphemeralStandby().catch(() => {});
    }, delayMs);
    this.ephemeralStandbyRefillTimer.unref?.();
  }

  /**
   * One-shot claim of a strictly unused pre-warmed anonymous BrowserContext+Target pair.
   * Never recycles a used page and never returns a default/persistent context.
   */
  claimEphemeralStandby(portalId: string): { browserContextId: string; session: CdpSession } | null {
    while (this.ephemeralStandbyPool.length > 0) {
      const entry = this.ephemeralStandbyPool.shift()!;
      this.standbyTargetIds.delete(entry.session.targetId);
      if (entry.session.closed) {
        void this.browserCdpRaw("Target.disposeBrowserContext", { browserContextId: entry.browserContextId }).catch(() => {});
        continue;
      }
      entry.session.rebindPortalId(portalId);
      this.registerSession(portalId, entry.session);
      this.scheduleEphemeralStandbyRefill();
      return entry;
    }
    return null;
  }

  getEphemeralStandbyCount(): number {
    return this.ephemeralStandbyPool.filter((e) => !e.session.closed).length;
  }

  private claimStandbySession(portalId: string): CdpSession | null {
    while (this.standbySessions.length > 0) {
      const s = this.standbySessions.shift()!;
      this.standbyTargetIds.delete(s.targetId);
      if (s.closed) continue;
      s.rebindPortalId(portalId);
      return s;
    }
    return null;
  }

  async activateTarget(targetId: string): Promise<void> {
    if (!targetId || !this.browserWs) return;
    await this.browserCdpRaw("Target.activateTarget", { targetId }).catch(() => {});
  }

  async attachExistingTarget(
    portalId: string,
    targetId: string,
    url = "about:blank",
    browserContextId?: string,
    opts?: {
      skipDeviceMetricsOverride?: boolean;
      externalResize?: (width: number, height: number, dpr: number) => Promise<void>;
      initialViewport?: { width?: number; height?: number; dpr?: number } | null;
    },
  ): Promise<CdpSession> {
    const existing = this.get(portalId);
    if (existing) return existing;
    this.viewerAudioTargets.delete(targetId);
    const byTarget = this.getByTargetId(targetId);
    if (byTarget) return byTarget;

    await this.ensureSharedBrowser();
    const isSoftware = Boolean(this.browserBinPath && /headless[_-]?shell/i.test(this.browserBinPath));
    const managedExternally = Boolean(opts?.skipDeviceMetricsOverride);
    const normVp = normalizeInitialViewport(opts?.initialViewport);
    const effectiveVp = normVp
      ? {
          width: normVp.width,
          height: normVp.height,
          dpr: resolveEffectiveViewportDpr(normVp.dpr, managedExternally, isSoftware, this.backingScale),
        }
      : null;
    const session = new CdpSession(portalId, targetId, url, browserContextId, isSoftware, effectiveVp, this.backingScale);
    if (effectiveVp && !managedExternally) {
      await this.syncTargetWindowBounds(targetId, effectiveVp.width, effectiveVp.height).catch(() => {});
    }
    this.viewerAudioTargets.delete(targetId);
    await this.connectSessionFast(session, targetId, {
      skipInitialNavigate: true,
      skipDeviceMetricsOverride: opts?.skipDeviceMetricsOverride,
      externalResize: opts?.externalResize,
      ...(!opts?.skipDeviceMetricsOverride
        ? { windowBoundsResize: (w, h) => this.syncTargetWindowBounds(targetId, w, h) }
        : {}),
    });
    this.registerSession(portalId, session);
    return session;
  }

  /**
   * When connected to the standalone CEF 158 plugin, ensures a shared OSR tab exists
   * for `portalId` and resolves its CDP `targetId` so desktop UI and AI agents operate
   * on the exact same live Chromium tab.
   */
  private async ensureSharedCefTabTarget(
    portalId: string,
    url: string,
    ephemeral: boolean,
    ownerSpaceId?: string,
    initialViewport?: { width?: number; height?: number; dpr?: number } | null,
  ): Promise<{ tabId: string; targetId: string; reused: boolean } | null> {
    if (!this.cefControl) return null;
    const { controlPort, token } = this.cefControl;
    const headers = {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    };
    const spaceId = portalId.replace(/^ptl-aib-/, "") || portalId;
    const normVp = normalizeInitialViewport(initialViewport);

    const findMatching = async (): Promise<{ tabId: string; targetId?: string } | null> => {
      try {
        const res = await fetch(`http://127.0.0.1:${controlPort}/v1/tabs`, {
          headers: { Authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(1500),
        });
        if (!res.ok) return null;
        const data = (await res.json()) as { tabs?: CefTabRef[] };
        const hit = pickOwnCefTab(data.tabs ?? [], spaceId);
        return hit?.tabId ? { tabId: hit.tabId, targetId: hit.targetId } : null;
      } catch {
        return null;
      }
    };

    const existing = await findMatching();
    let tabId = existing?.tabId ?? spaceId;
    const reused = Boolean(existing);

    if (!existing) {
      try {
        const createRes = await fetch(`http://127.0.0.1:${controlPort}/v1/tabs/create`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            tabId: spaceId,
            // The browser space the page belongs to, so the desktop pane of that space finds this tab.
            spaceId: ownerSpaceId || spaceId,
            url: url || "about:blank",
            width: normVp?.width ?? VIEWPORT_W,
            height: normVp?.height ?? VIEWPORT_H,
            dpr: normVp?.dpr ?? 2,
            frameRate: 240,
            ephemeral,
          }),
          signal: AbortSignal.timeout(8000),
        });
        if (!createRes.ok) return null;
        const created = (await createRes.json()) as { tab?: { tabId?: string; targetId?: string } };
        if (created.tab?.tabId) tabId = created.tab.tabId;
        if (created.tab?.targetId) {
          return { tabId, targetId: created.tab.targetId, reused: false };
        }
      } catch {
        return null;
      }
    }

    for (let i = 0; i < 20; i += 1) {
      const m = await findMatching();
      if (m?.targetId) {
        return { tabId: m.tabId, targetId: m.targetId, reused };
      }
      await new Promise((r) => setTimeout(r, 80));
    }
    return null;
  }

  /** Bind to the muted process and browser socket that created this target, never its successor. */
  private mutedBrowserLease(): (() => boolean) | undefined {
    const proc = this.browserProc;
    const socket = this.browserWs;
    const host = this.browserHost;
    if (!proc?.pid || !socket || !host || !URL.canParse(socket.url)) return;
    const endpoint = new URL(socket.url);
    if (endpoint.protocol !== "ws:" || endpoint.host !== host || !endpoint.pathname.startsWith("/devtools/browser/")
      || !["localhost", "127.0.0.1", "[::1]"].includes(endpoint.hostname)) return;
    const current = () => this.browserProc === proc && this.browserWs === socket && this.browserHost === host
      && !proc.killed && proc.exitCode === null && proc.signalCode === null && proc.spawnargs?.includes("--mute-audio") === true
      && socket.readyState === WebSocket.OPEN && !this.attachedExternalCef && !this.cefControl;
    return current() ? current : undefined;
  }

  private async reserveViewerAudio(session: CdpSession, sameBrowser: () => boolean): Promise<ViewerAudioLease | undefined> {
    const { portalId, targetId, browserContextId } = session;
    if (!portalId || this.viewerAudioTargets.has(targetId) || this.sessionsByTargetId.has(targetId)) return;
    const revoke = () => {
      if (this.viewerAudioTargets.get(targetId)?.session === session) this.viewerAudioTargets.delete(targetId);
    };
    const current = () => this.viewerAudioTargets.get(targetId)?.session === session && sameBrowser()
      && !session.closed && session.portalId === portalId && session.targetId === targetId
      && this.explicitTargets.has(targetId) && !this.standbyTargetIds.has(targetId) && !this.cefTabByPortal.has(portalId)
      && (!this.sessions.has(portalId) || this.sessions.get(portalId) === session)
      && (!this.sessionsByTargetId.has(targetId) || this.sessionsByTargetId.get(targetId) === session);
    const lease = { portalId, session, current, revoke };
    this.viewerAudioTargets.set(targetId, lease);
    // Check before our own page socket attaches. Discovery alone is not a debugger attachment.
    const info = current()
      ? await this.browserCdpRaw("Target.getTargetInfo", { targetId }).then((r) => r?.targetInfo).catch(() => null)
      : null;
    if (current() && info?.targetId === targetId && info.type === "page" && info.url === "about:blank"
      && info.attached === false && !info.openerId && !info.openerFrameId && !info.parentFrameId && !info.subtype
      && (!browserContextId || browserContextId === info.browserContextId)) return lease;
    revoke();
    return;
  }

  isExclusiveAudioTarget(portalId: string, session: CdpSession): boolean {
    const lease = this.viewerAudioTargets.get(session.targetId);
    if (!lease || lease.session !== session || lease.portalId !== portalId) return false;
    if (lease.current() && session.hasViewerAudioConnection() && this.get(portalId) === session
      && this.getByTargetId(session.targetId) === session) {
      for (const [key, other] of this.sessions) {
        if (key !== portalId && other.targetId === session.targetId) {
          lease.revoke();
          return false;
        }
      }
      return true;
    }
    lease.revoke();
    return false;
  }

  async open(
    portalId: string,
    url: string,
    opts?: {
      browserContextId?: string;
      spaceId?: string;
      fastOpen?: boolean;
      viewerAudioCandidate?: boolean;
      viewport?: { width?: number; height?: number; dpr?: number } | null;
    },
  ): Promise<{ url: string; title: string; targetId: string; audioCandidate?: true }> {
    const initialVp = normalizeInitialViewport(opts?.viewport);
    const existing = this.get(portalId);
    if (existing) {
      this.viewerAudioTargets.delete(existing.targetId);
      if (initialVp) {
        await existing.setViewport(initialVp.width, initialVp.height, initialVp.dpr).catch(() => {});
      }
      await existing.navigateTo(url, 15_000, { fastOpen: opts?.fastOpen });
      return { url: existing.url, title: existing.title, targetId: existing.targetId };
    }

    // Only upgrade from an idle fallback browser to CEF when selectCdpBrowserBackend prefers CEF
    // (never downgrade a running full-codec System Chrome/Edge/Brave into codec-less stock CEF).
    if (!this.attachedExternalCef && !this.hasExplicitChromeOverride() && this.sessions.size === 0 && this.browserProc) {
      const cefNow = await discoverRunningCefCdpEndpoint();
      if (cefNow) {
        const currentCaps = classifyBrowserMediaCapabilities(this.browserBinPath);
        const nextBackend = selectCdpBrowserBackend({
          explicitChromeBin: null,
          enginePreference: brandEnv("BROWSER_ENGINE") ?? "auto",
          cefEndpoint: cefNow,
          fullCodecSystemBin: currentCaps.proprietaryCodecs ? this.browserBinPath : null,
          fallbackChromiumBin: currentCaps.proprietaryCodecs ? null : this.browserBinPath,
        });
        if (nextBackend?.kind === "cef") {
          this.cleanupSharedBrowser(true);
        }
      }
    }

    await this.ensureSharedBrowser();

    const mutedBrowser = opts?.viewerAudioCandidate === true ? this.mutedBrowserLease() : undefined;

    // When attached to standalone CEF 158, share the exact same OSR tab between desktop UI and hostd AI agents.
    if (this.attachedExternalCef && this.cefControl) {
      const shared = await this.ensureSharedCefTabTarget(
        portalId,
        url,
        Boolean(opts?.browserContextId),
        opts?.spaceId,
        initialVp,
      );
      if (shared) {
        this.cefTabByPortal.set(portalId, { tabId: shared.tabId, ownedByHostd: !shared.reused });
        const session = await this.attachExistingTarget(
          portalId,
          shared.targetId,
          url,
          opts?.browserContextId,
          {
            skipDeviceMetricsOverride: true,
            externalResize: async (width, height, dpr) => {
              if (!this.cefControl) return;
              const { controlPort, token } = this.cefControl;
              await fetch(
                `http://127.0.0.1:${controlPort}/v1/tabs/${encodeURIComponent(shared.tabId)}/resize`,
                {
                  method: "POST",
                  headers: {
                    Authorization: `Bearer ${token}`,
                    "Content-Type": "application/json",
                  },
                  body: JSON.stringify({ width, height, dpr }),
                  signal: AbortSignal.timeout(4_000),
                },
              );
            },
          },
        );
        if (shared.reused && url && url !== "about:blank" && session.url !== url) {
          await session.navigateTo(url, 15_000, { fastOpen: opts?.fastOpen });
        }
        return { url: session.url, title: session.title, targetId: session.targetId };
      }
    }

    // Fast path: claim a pre-warmed connected `about:blank` page for the persistent default context (<10ms).
    if (!mutedBrowser && !opts?.browserContextId && !this.attachedExternalCef) {
      const standby = this.claimStandbySession(portalId);
      if (standby) {
        this.registerSession(portalId, standby);
        // Pre-size standby tab to exact stage viewport BEFORE first frame or navigation (zero 1280×820 62% flash!).
        if (initialVp) {
          await standby.setViewport(initialVp.width, initialVp.height, initialVp.dpr).catch(() => {});
        }
        if (url && url !== "about:blank") {
          await standby.navigateTo(url, 15_000, { fastOpen: opts?.fastOpen });
        }
        this.scheduleStandbyRefill();
        return { url: standby.url, title: standby.title, targetId: standby.targetId };
      }
    }

    const created = (await this.createPageTarget({
      url: "about:blank",
      ...(initialVp ? { width: initialVp.width, height: initialVp.height } : {}),
      ...(opts?.browserContextId ? { browserContextId: opts.browserContextId } : {}),
    })) as { targetId?: string };
    const targetId = created?.targetId;
    if (!targetId) throw new Error("无法创建远端浏览器标签页");

    const isSoftware = Boolean(this.browserBinPath && /headless[_-]?shell/i.test(this.browserBinPath));
    const effectiveOpenVp = initialVp
      ? {
          width: initialVp.width,
          height: initialVp.height,
          dpr: resolveEffectiveViewportDpr(initialVp.dpr, this.attachedExternalCef, isSoftware, this.backingScale),
        }
      : null;
    const session = new CdpSession(portalId, targetId, url, opts?.browserContextId, isSoftware, effectiveOpenVp, this.backingScale);
    try {
      if (initialVp) {
        await this.syncTargetWindowBounds(targetId, initialVp.width, initialVp.height).catch(() => {});
      }
      const audio = mutedBrowser ? await this.reserveViewerAudio(session, mutedBrowser) : undefined;
      await this.connectSessionFast(session, targetId, {
        ...(audio?.current() ? { muteAudio: false, viewerAudio: audio } : {}),
        fastOpen: opts?.fastOpen,
        windowBoundsResize: (w, h) => this.syncTargetWindowBounds(targetId, w, h),
      });
      if (audio && !audio.current()) audio.revoke();
      this.registerSession(portalId, session);
      if (!opts?.browserContextId) {
        this.scheduleStandbyRefill();
      }
      const audioCandidate = audio && this.isExclusiveAudioTarget(portalId, session);
      return { url: session.url, title: session.title, targetId, ...(audioCandidate ? { audioCandidate: true as const } : {}) };
    } catch (err) {
      if (this.viewerAudioTargets.get(targetId)?.session === session) this.viewerAudioTargets.delete(targetId);
      session.close();
      void this.browserCdpRaw("Target.closeTarget", { targetId }).catch(() => {});
      throw err;
    }
  }

  /** Launches a visible native Chrome/Edge/Brave window for manual user takeover on the given URL. */
  async popoutUrl(url: string): Promise<{ launched: boolean; bin?: string; note: string }> {
    const guiBin = await findChromiumBinary(process.platform, process.env, { headedOnly: true });
    if (!guiBin) {
      return { launched: false, note: "本机未找到可用的有头浏览器程序，请在当前标签页直接操作" };
    }
    const target = /^https?:\/\//i.test(url) ? url : "about:blank";
    const child = spawn(guiBin, ["--new-window", target], {
      detached: true,
      stdio: "ignore",
    });
    child.unref();
    return { launched: true, bin: guiBin, note: "已弹出独立浏览器窗口" };
  }

  close(portalId: string): void {
    for (const lease of this.viewerAudioTargets.values()) if (lease.portalId === portalId) lease.revoke();
    const s = this.sessions.get(portalId);
    const cefMeta = this.cefTabByPortal.get(portalId);
    this.cefTabByPortal.delete(portalId);
    if (!s) return;
    this.sessions.delete(portalId);
    this.sessionsByTargetId.delete(s.targetId);
    s.close();
    if (cefMeta) {
      // Only close the underlying CEF tab if hostd created it; if Desktop UI already
      // owned that tab (`ownedByHostd === false`), only detach the CDP WebSocket.
      if (cefMeta.ownedByHostd && this.cefControl) {
        const { controlPort, token } = this.cefControl;
        void fetch(
          `http://127.0.0.1:${controlPort}/v1/tabs/${encodeURIComponent(cefMeta.tabId)}/close`,
          {
            method: "POST",
            headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
            body: "{}",
            signal: AbortSignal.timeout(2000),
          },
        ).catch(() => {
          void this.browserCdpRaw("Target.closeTarget", { targetId: s.targetId }).catch(() => {});
        });
      }
    } else {
      void this.browserCdpRaw("Target.closeTarget", { targetId: s.targetId }).catch(() => {});
    }
    this.idleSupervisor.reconcile();
  }

  closeAll(): void {
    this.disposeStandbySessions(true);
    for (const id of [...this.sessions.keys()]) {
      const s = this.sessions.get(id);
      if (s) {
        this.sessions.delete(id);
        this.sessionsByTargetId.delete(s.targetId);
        s.close();
        void this.browserCdpRaw("Target.closeTarget", { targetId: s.targetId }).catch(() => {});
      }
    }
    this.sessions.clear();
    this.sessionsByTargetId.clear();
    this.cleanupSharedBrowser(true);
    if (!this.isPersistentRuntime) {
      try {
        rmSync(this.runtimeDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
  }
}
