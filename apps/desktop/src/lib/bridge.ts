import { isBenignMonacoCanceledRejection } from "./monacoCancelGuard";
import { hasGlobalErrorEventBeenHandled, isActionErrorReporterActive } from "./globalErrorDedup";
import {
  LATEST_MANIFEST_URL, LATEST_SUMS_URL, RELEASES_LIST_API_URL, RELEASE_REPO, alternateReleaseUrl,
  SOURCE_PROBE_SLACK_MS, SOURCE_PROBE_TIMEOUT_MS,
  cachedWinner,
  compareVersions,
  decideRegion,
  isPrereleaseVersion,
  isReleaseEligibleForChannel,
  localTimeZone,
  normalizeUpdateChannel,
  orderWithPreferredSource,
  parseReleaseManifest,
  parseVersion,
  pickLowestLatency, pickPreferredChannelAsset, pickPreferredChannelAssetFromSums, releaseAssetBrandAliases,
  releaseAssetNameForChannel, releaseFromSums, resolveAssetFileNameCandidates, resolveChannelFromManifest,
  resolvePreferredAssetFileName, resolvePreferredSource, sourceLabel, sourcePrefixes, sourceUrl, withWinnerFirst,
  type PutFile,
  type BrowserSpacePageSummary,
  type BrowserSpaceSummary,
  type Region,
  type RegionDecision,
  type RegionSetting,
  type ReleaseChannelId,
  type ReleaseManifest,
  type SourceCache,
  type SourceProbe,
  type UpdateChannel,
} from "@herdr-pocket/protocol";
import { desktopSessionStore, type DesktopSessionStore } from "./sessionStore";
import { clearVaultSession, readVaultSession, recognizeWebDevice, writeVaultSession } from "./h5Identity";
import { logger } from "./log";
import { isAgentAlertRecentlyNotified, markAgentAlertNotified, resetSoundEventGateForTest } from "./soundEventGate";
export { isAgentAlertRecentlyNotified, markAgentAlertNotified };
import { OPTIONAL_IMAGE_ATTR, resourceErrorLevel } from "./chatImages";
import { dispatchHarmonyNotification } from "./harmonyNotification";
import type { ElementGrabPayload } from "./browserAnnotations";

declare const __POCKET_TARGET__: "desktop" | "harmony" | "web";
declare const __APP_VERSION__: string;

export type PlatformKind =
  | "macos"
  | "windows"
  | "linux"
  | "openharmony"
  | "web"
  | "h5-ios"
  | "h5-ipados"
  | "h5-android"
  | "h5-harmony"
  | "h5-macos"
  | "h5-windows"
  | "h5-linux"
  | "h5-web";

export interface SavedSession {
  server: string;
  token: string;
  deviceId: string;
  deviceName: string;
  lastServer?: string;
}

/** A program this computer needs before its agents show up (see hostd_status in src-tauri). */
export interface LocalDep {
  id: "herdr" | "hc" | "herdr-pocket" | "uniflo";
  found: boolean;
  /** Agents still show up without it. */
  optional: boolean;
}

export interface HostdLocalStatus {
  /** hostd.json exists. */
  installed: boolean;
  /** hostd.json has a server and a device token, so this computer is logged in. */
  configured: boolean;
  server?: string;
  deviceId?: string;
  deviceName?: string;
  /** The daemon answers on its control socket; absent where that cannot be checked. */
  running?: boolean;
  deps: LocalDep[];
}

export interface HarmonyBridgeApi {
  platform?: () => string;
  deviceName?: () => string;
  appVersion?: () => string;
  getPref?: (key: string) => string;
  setPref?: (key: string, val: string) => void;
  deletePref?: (key: string) => void;
  notify?: (title: string, body: string) => Promise<string | boolean | void> | string | boolean | void;
  requestNotificationPermission?: () => Promise<boolean> | boolean;
  openExternal?: (url: string) => void;
  requestMicrophone?: () => Promise<boolean> | boolean;
  requestCamera?: () => Promise<boolean> | boolean;
  getSafeArea?: () => string;
  getKeyboardHeight?: () => number;
  consumePendingOpenUrl?: () => string;
  takePendingOpenUrl?: () => string;
}

declare global {
  interface Window {
    __TAURI_INTERNALS__?: unknown;
    /** The desktop app's version, set by its native side (src-tauri/src/webdiag.rs). */
    __POCKET_APP_VERSION__?: string;
    /** This machine's hostd deviceId (if already logged in at launch), set by src-tauri/src/webdiag.rs. */
    __POCKET_LOCAL_HOST_ID__?: string | null;
    PocketHarmony?: HarmonyBridgeApi;
    __POCKET_SET_SAFE_AREA__?: (topPx: number, bottomPx: number) => void;
    __POCKET_SET_KEYBOARD__?: (heightPx: number, open: boolean) => void;
    __POCKET_OPEN_URL__?: (url: string) => void;
    __POCKET_DRAIN_OPEN_URLS__?: () => void;
    __POCKET_PENDING_OPEN_URL__?: string;
  }
}

export const IS_HARMONY_TARGET =
  typeof __POCKET_TARGET__ !== "undefined" && __POCKET_TARGET__ === "harmony";

export function isTauri(): boolean {
  return typeof window !== "undefined" && Boolean(window.__TAURI_INTERNALS__);
}

export function isHarmony(): boolean {
  if (IS_HARMONY_TARGET) return true;
  return typeof window !== "undefined" && Boolean(window.PocketHarmony);
}

export const isHarmonyClient = isHarmony;

export function isH5Web(): boolean {
  return typeof window !== "undefined" && !isTauri() && !isHarmony();
}

export function appVersion(): string {
  const w = typeof window !== "undefined" ? window : undefined;
  const fromHarmony = w?.PocketHarmony?.appVersion?.();
  if (fromHarmony && fromHarmony.trim()) return fromHarmony.trim();
  // Desktop: the running app's own version (what Tauri's getVersion() returns), set by
  // src-tauri/src/webdiag.rs before this page's scripts run.
  const fromTauri = w?.__POCKET_APP_VERSION__;
  if (fromTauri && fromTauri.trim()) return fromTauri.trim();
  return typeof __APP_VERSION__ !== "undefined" ? __APP_VERSION__ : "0.2.0";
}

export function detectPlatform(): PlatformKind {
  if (isHarmony()) return "openharmony";
  if (!isTauri() && typeof navigator !== "undefined") {
    return recognizeWebDevice().platform;
  }
  const nav = typeof navigator !== "undefined" ? `${navigator.platform} ${navigator.userAgent}`.toLowerCase() : "";
  if (nav.includes("mac")) return "macos";
  if (nav.includes("win")) return "windows";
  if (nav.includes("linux") && !nav.includes("android")) return "linux";
  return isTauri() ? "macos" : "web";
}

/**
 * Identifies Linux WebKit2GTK runtime (Tauri Linux desktop WebView or non-Chromium WebKit on Linux)
 * so CSS can apply paint containment and low-frequency animation budgets without affecting macOS/Windows.
 */
export function isLinuxWebKitPlatform(
  platform: PlatformKind = detectPlatform(),
  tauri: boolean = isTauri(),
  userAgent: string = typeof navigator !== "undefined" ? navigator.userAgent : "",
): boolean {
  if (platform !== "linux") return false;
  if (tauri) return true;
  const ua = userAgent.toLowerCase();
  return ua.includes("applewebkit") && !ua.includes("chrome") && !ua.includes("chromium") && !ua.includes("edg");
}

/**
 * Resolves the root `html[data-platform]` attribute value, tagging Linux WebKit2GTK explicitly
 * as `"linux-webkit"` while preserving all other `detectPlatform()` values unchanged.
 */
export function resolveDocumentPlatformAttr(
  platform: PlatformKind = detectPlatform(),
  tauri: boolean = isTauri(),
  userAgent: string = typeof navigator !== "undefined" ? navigator.userAgent : "",
): string {
  return isLinuxWebKitPlatform(platform, tauri, userAgent) ? "linux-webkit" : platform;
}

export function defaultDeviceName(): string {
  const harmonyName = window.PocketHarmony?.deviceName?.();
  if (harmonyName && harmonyName.trim()) return harmonyName.trim().slice(0, 40);
  if (!isTauri() && typeof navigator !== "undefined") {
    return recognizeWebDevice().name;
  }
  const p = detectPlatform();
  if (p === "openharmony") return "我的鸿蒙设备";
  if (p === "macos") return "我的 Mac";
  if (p === "windows") return "我的 Windows 电脑";
  if (p === "linux") return "我的 Linux 电脑";
  return "我的浏览器";
}

async function tauriInvoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const mod = await import("@tauri-apps/api/core");
  return mod.invoke<T>(cmd, args);
}

const SESSION_KEY = "herdr-pocket-client-session-v1";

/** Desktop: session.json through Rust only (see sessionStore.ts); browser and Harmony builds below. */
let desktopStore: DesktopSessionStore<SavedSession> | null = null;
function desktopSessions(): DesktopSessionStore<SavedSession> {
  const log = (level: "info" | "warn") => (msg: string, data?: Record<string, unknown>) => {
    void tauriInvoke("log_write", { level, kind: "pair.session", msg, data: data ?? null }).catch(() => undefined);
  };
  desktopStore ??= desktopSessionStore<SavedSession>({
    load: () => tauriInvoke<SavedSession | null>("load_auth"),
    save: (session) => tauriInvoke<void>("save_auth", { session }),
    clear: () => tauriInvoke<void>("clear_auth"),
    legacyGet: () => localStorage.getItem(SESSION_KEY),
    legacyRemove: () => localStorage.removeItem(SESSION_KEY),
    warn: log("warn"),
    info: log("info"),
  });
  return desktopStore;
}

export async function loadSession(): Promise<SavedSession | null> {
  if (isTauri()) return desktopSessions().load();
  if (window.PocketHarmony?.getPref) {
    try {
      const raw = window.PocketHarmony.getPref(SESSION_KEY);
      if (raw) return JSON.parse(raw) as SavedSession;
    } catch {
      // ignore
    }
  }
  return readVaultSession<SavedSession>();
}

export async function saveSession(session: SavedSession): Promise<void> {
  if (isTauri()) return desktopSessions().save(session);
  const encoded = JSON.stringify(session);
  if (window.PocketHarmony?.setPref) {
    try {
      window.PocketHarmony.setPref(SESSION_KEY, encoded);
    } catch {
      // Fallback below
    }
  }
  await writeVaultSession(session);
}

export async function clearSession(): Promise<void> {
  if (isTauri()) return desktopSessions().clear();
  if (window.PocketHarmony?.deletePref) {
    try {
      window.PocketHarmony.deletePref(SESSION_KEY);
    } catch {
      // ignore
    }
  }
  await clearVaultSession();
}

export const loadDesktopServerProfiles = (): Promise<string | null> => isTauri() ? tauriInvoke<string | null>("load_server_profiles").catch(() => null) : Promise.resolve(null);
export const saveDesktopServerProfiles = (payload: string): Promise<void> => isTauri() ? tauriInvoke<void>("save_server_profiles", { payload }).catch(() => undefined) : Promise.resolve();
export const clearDesktopServerProfiles = (): Promise<void> => isTauri() ? tauriInvoke<void>("clear_server_profiles").catch(() => undefined) : Promise.resolve();

export async function getHostdStatus(): Promise<HostdLocalStatus | null> {
  if (!isTauri()) return null;
  try {
    return await tauriInvoke<HostdLocalStatus>("hostd_status");
  } catch {
    return null;
  }
}

/** A one-time viewer pairing code made with this computer's herdr-pocket login. */
export interface LocalPairCode {
  /** The relay hostd.json points at, normalised like the app stores it. */
  server: string;
  code: string;
  expiresAt: number;
  link: string;
}

/** Rejects with an Error whose `code` is `not_logged_in`, `offline`, `unauthorized` or the relay's own code. */
export type LocalPairError = Error & { code: string };

/**
 * Asks the relay this computer's herdr-pocket is logged in to for a viewer pairing code (desktop
 * app only). The daemon's token is used inside the native side and never reaches this page.
 */
export async function getLocalPairCode(): Promise<LocalPairCode> {
  if (!isTauri()) throw Object.assign(new Error("只有桌面应用能使用本机的 atma 登录"), { code: "unsupported" });
  try {
    return await tauriInvoke<LocalPairCode>("hostd_local_pair_code");
  } catch (err) {
    const e = err as { code?: string; message?: string } | string;
    if (typeof e === "string") throw Object.assign(new Error(e), { code: "internal" });
    throw Object.assign(new Error(e?.message || "无法使用本机登录"), { code: e?.code || "internal" });
  }
}

export interface NativeRelayHttpRequest {
  server: string;
  path: string;
  method?: string;
  token?: string;
  body?: string;
  timeoutMs?: number;
}

export interface NativeRelayHttpResponse {
  status: number;
  bodyText: string;
}

/**
 * Native Tauri HTTP fallback for relay `/v1/*` requests when WKWebView `fetch()` is blocked by
 * ATS (for example plain `http://` self-hosted relays). Returns `null` outside Tauri.
 */
export async function relayHttpRequestNative(
  req: NativeRelayHttpRequest,
): Promise<NativeRelayHttpResponse | null> {
  if (!isTauri()) return null;
  try {
    return await tauriInvoke<NativeRelayHttpResponse>("relay_http_request", { req });
  } catch (err) {
    const e = err as { code?: string; message?: string } | string;
    if (typeof e === "string") throw Object.assign(new Error(e), { code: "offline" });
    throw Object.assign(new Error(e?.message || "中转请求失败"), { code: e?.code || "offline" });
  }
}

export interface SystemNotificationOptions {
  subtitle?: string;
  osSound?: "default" | "none";
  soundId?: string;
  volume?: number;
  forceForeground?: boolean;
  /** Bypass duplicate suppression (reserved for manual test notifications). */
  skipDedup?: boolean;
  dedupKey?: string;
}

export interface SystemNotificationResult {
  ok: boolean;
  status: "sent" | "denied" | "unsupported" | "error";
  permission?: "granted" | "denied" | "notDetermined" | "provisional" | "unknown";
  backend?: string;
  /** True when the OS notification or native sound player actually played audio. */
  soundPlayed?: boolean;
  detail?: string;
  deduped?: boolean;
}

const RECENT_NOTIF_TTL_MS = 3500;
const recentNotifSentAt = new Map<string, number>();

export function resetNotificationDedupForTest(): void {
  recentNotifSentAt.clear();
  resetSoundEventGateForTest();
}

/** Non-mutating peek for whether `key` is already inside the recent notification dedup window. */
export function isSystemNotificationRecentlyDeduped(key: string, now = Date.now()): boolean {
  const prev = recentNotifSentAt.get(key);
  return prev !== undefined && now >= prev && now - prev < RECENT_NOTIF_TTL_MS;
}

function isRecentDuplicateNotification(key: string): boolean {
  const now = Date.now();
  for (const [k, ts] of recentNotifSentAt) {
    if (now - ts > RECENT_NOTIF_TTL_MS) recentNotifSentAt.delete(k);
  }
  const prev = recentNotifSentAt.get(key);
  if (prev !== undefined && now - prev < RECENT_NOTIF_TTL_MS) {
    return true;
  }
  recentNotifSentAt.set(key, now);
  return false;
}

export async function pushSystemNotification(
  title: string,
  body: string,
  opts?: SystemNotificationOptions,
): Promise<SystemNotificationResult> {
  const dedupKey = opts?.dedupKey ?? `${title}\0${body}`;
  if (!opts?.skipDedup && isRecentDuplicateNotification(dedupKey)) {
    return { ok: true, status: "sent", backend: "dedup", deduped: true, soundPlayed: false };
  }

  if (typeof window !== "undefined" && window.PocketHarmony?.notify) {
    return dispatchHarmonyNotification(window.PocketHarmony, title, body, opts);
  }
  if (isTauri()) {
    try {
      const res = await tauriInvoke<{
        delivered: boolean;
        permission: "granted" | "denied" | "notDetermined" | "provisional" | "unknown";
        backend: string;
        soundPlayed?: boolean;
        detail?: string;
      }>("notification_send_native", {
        req: {
          title,
          body,
          subtitle: opts?.subtitle ?? null,
          osSound: opts?.osSound ?? "none",
          soundId: opts?.soundId ?? null,
          volume: opts?.volume ?? null,
          forceForeground: opts?.forceForeground ?? false,
        },
      });
      return {
        ok: res.delivered,
        status: res.delivered ? "sent" : res.permission === "denied" ? "denied" : "error",
        permission: res.permission,
        backend: res.backend,
        soundPlayed: Boolean(res.soundPlayed),
        detail: res.detail,
      };
    } catch {
      // Fallback to plugin-notification for older builds without notification_send_native.
      try {
        const notif = await import("@tauri-apps/plugin-notification");
        let granted = await notif.isPermissionGranted();
        if (!granted) {
          granted = (await notif.requestPermission()) === "granted";
        }
        if (granted) {
          notif.sendNotification({ title, body });
          return {
            ok: true,
            status: "sent",
            permission: "granted",
            backend: "tauri-plugin",
            soundPlayed: opts?.osSound === "default",
          };
        }
        return {
          ok: false,
          status: "denied",
          permission: "denied",
          backend: "tauri-plugin",
          soundPlayed: false,
          detail: "系统未授予通知权限",
        };
      } catch (err) {
        return {
          ok: false,
          status: "error",
          permission: "unknown",
          backend: "tauri-plugin",
          soundPlayed: false,
          detail: err instanceof Error ? err.message : String(err),
        };
      }
    }
  }
  if (typeof Notification !== "undefined") {
    const webSilent = opts?.osSound === "none";
    if (Notification.permission === "granted") {
      new Notification(title, { body, silent: webSilent });
      return {
        ok: true,
        status: "sent",
        permission: "granted",
        backend: "web",
        soundPlayed: !webSilent,
      };
    }
    if (Notification.permission === "default") {
      const p = await Notification.requestPermission().catch(() => "denied");
      if (p === "granted") {
        new Notification(title, { body, silent: webSilent });
        return {
          ok: true,
          status: "sent",
          permission: "granted",
          backend: "web",
          soundPlayed: !webSilent,
        };
      }
      return {
        ok: false,
        status: "denied",
        permission: "denied",
        backend: "web",
        soundPlayed: false,
        detail: "浏览器通知权限未开启，请在浏览器地址栏站点设置中允许通知",
      };
    }
    return {
      ok: false,
      status: "denied",
      permission: "denied",
      backend: "web",
      soundPlayed: false,
      detail: "浏览器已拦截通知，请在站点权限中允许通知",
    };
  }
  return {
    ok: false,
    status: "unsupported",
    permission: "unknown",
    backend: "none",
    soundPlayed: false,
    detail: "当前运行环境不支持系统通知",
  };
}

export async function requestMicrophonePermission(): Promise<boolean> {
  if (window.PocketHarmony?.requestMicrophone) {
    try {
      const ok = await window.PocketHarmony.requestMicrophone();
      return Boolean(ok);
    } catch {
      return false;
    }
  }
  return true;
}

export async function openExternalUrl(url: string): Promise<void> {
  if (window.PocketHarmony?.openExternal) {
    try {
      window.PocketHarmony.openExternal(url);
      return;
    } catch {
      // fallback
    }
  }
  if (isTauri()) {
    try {
      const opener = await import("@tauri-apps/plugin-opener");
      await opener.openUrl(url);
      return;
    } catch {
      // fallback
    }
  }
  window.open(url, "_blank", "noopener,noreferrer");
}

let cachedTauriInvokePromise: Promise<((cmd: string, args?: unknown) => Promise<unknown>) | null> | null = null;

function getTauriCoreInvoke(): Promise<((cmd: string, args?: unknown) => Promise<unknown>) | null> {
  if (!cachedTauriInvokePromise) {
    cachedTauriInvokePromise = import("@tauri-apps/api/core")
      .then((m) => m.invoke as (cmd: string, args?: unknown) => Promise<unknown>)
      .catch(() => null);
  }
  return cachedTauriInvokePromise;
}

export async function copyToClipboard(text: string): Promise<boolean> {
  // Tauri accepts a raw Uint8Array body. Avoid serializing an entire file as a
  // JSON string, selecting it in a second textarea or building a rich HTML copy.
  if (isTauri() && detectPlatform() === "macos") {
    try {
      const invoke = await getTauriCoreInvoke();
      if (invoke && (await invoke("write_plain_clipboard", new TextEncoder().encode(text)))) return true;
    } catch {
      // An older desktop shell may not expose this command yet.
    }
  }
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    if (typeof document === "undefined") return false;
    let copied = false;
    const onCopy = (event: ClipboardEvent) => {
      event.preventDefault();
      event.stopImmediatePropagation();
      if (event.clipboardData) {
        event.clipboardData.setData("text/plain", text);
        copied = true;
      }
    };
    document.addEventListener("copy", onCopy, true);
    try {
      return document.execCommand("copy") && copied;
    } catch {
      return false;
    } finally {
      document.removeEventListener("copy", onCopy, true);
    }
  }
}

export async function readFromClipboard(): Promise<string> {
  try {
    if (typeof navigator !== "undefined" && navigator.clipboard?.readText) {
      return await navigator.clipboard.readText();
    }
  } catch {
    // permission denied or unsupported context
  }
  return "";
}

export function assetUrl(path: string): string {
  const clean = path.replace(/^\/+/, "");
  return `./assets/${clean}`;
}

export async function encodeImageFiles(files: File[], maxCount = 6, maxSide = 1280): Promise<PutFile[]> {
  const picked = files.filter((f) => f.type.startsWith("image/")).slice(0, maxCount);
  const out: PutFile[] = [];
  for (const file of picked) {
    const dataUrl = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ""));
      reader.onerror = () => reject(new Error("读取图片失败"));
      reader.readAsDataURL(file);
    });
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("图片解码失败"));
      el.src = dataUrl;
    });
    const scale = Math.min(1, maxSide / Math.max(img.width || 1, img.height || 1));
    const w = Math.max(1, Math.round((img.width || 1) * scale));
    const h = Math.max(1, Math.round((img.height || 1) * scale));
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d");
    if (!ctx) continue;
    ctx.drawImage(img, 0, 0, w, h);
    const jpegUrl = canvas.toDataURL("image/jpeg", 0.84);
    const b64 = jpegUrl.split(",")[1] ?? "";
    if (!b64) continue;
    const baseName = file.name.replace(/\.[^.]+$/, "") || "image";
    out.push({ name: `${baseName}.jpg`, mime: "image/jpeg", data: b64 });
  }
  return out;
}

export interface ReleaseNotesInfo {
  body: string;
  url: string;
  publishedAt: string;
}

export interface GithubReleaseAsset {
  name: string;
  size: number;
  browserDownloadUrl: string;
  sha256?: string;
}

export interface GithubLatestRelease {
  version: string;
  tagName: string;
  htmlUrl: string;
  publishedAt: string;
  body: string;
  assets: GithubReleaseAsset[];
}

export interface UpdateProgressEvent {
  phase: "downloading" | "verifying" | "staging" | "ready" | "restarting" | "error";
  version: string;
  downloadedBytes: number;
  totalBytes?: number;
  percent?: number;
  source?: string;
  message?: string;
}

export interface StagedUpdateResult {
  version: string;
  ready: boolean;
}

export interface ReleaseUpdateInfo {
  current: string;
  latest: string;
  hasUpdate: boolean;
  /** Release channel queried (`"stable"` default, `"beta"` opt-in). */
  channel?: UpdateChannel;
  /** True when `latest` is a pre-release build (e.g. `0.3.12-beta.1`). */
  prerelease?: boolean;
  pageUrl: string;
  /** The installer through the source that answered (a mirror or github.com). */
  downloadUrl: string;
  assetName: string;
  downloadUrls: string[];
  sha256?: string;
  assetSize?: number;
  notes?: ReleaseNotesInfo | null;
  region: Region;
  regionReason: RegionDecision["reason"];
  /** `github.com` or the mirror's host. */
  source: string;
  /** This check's race; absent when a remembered winner answered. */
  probes?: SourceProbe[];
}

/**
 * `"cn"`/`"global"` forces the region; an object passes what config.json says
 * (`update.region`, `update.mirrors`). Without one, the desktop app reads config.json itself.
 */
export type UpdateCheckOptions =
  | Region
  | {
      region?: Region;
      setting?: RegionSetting | string;
      mirrors?: string[];
      preferredSource?: string;
      channel?: UpdateChannel;
      forceRace?: boolean;
      relayServer?: string;
      minExpectedVersion?: string;
    };

async function detectMacArch(): Promise<"arm64" | "x64"> {
  if (isTauri()) {
    try {
      const arch = await tauriInvoke<string>("runtime_arch");
      if (arch === "aarch64" || arch === "arm64") return "arm64";
      if (arch === "x86_64" || arch === "x64") return "x64";
    } catch {
      // Fallback to navigator heuristic outside Tauri
    }
  }
  return typeof navigator !== "undefined" && /intel|x86_64/i.test(navigator.userAgent) ? "x64" : "arm64";
}

export function desktopReleaseChannel(
  platform: PlatformKind = detectPlatform(),
  macArch: "arm64" | "x64" = "arm64",
): ReleaseChannelId {
  switch (platform) {
    case "openharmony":
      return "harmonyos-arm64";
    case "macos":
      return macArch === "x64" ? "macos-x64" : "macos-arm64";
    case "windows":
      return "windows-x64-setup";
    case "linux":
      return "linux-x64-appimage";
    default:
      return "bundle";
  }
}

export function platformAssetNameHint(version: string): string {
  const platform = detectPlatform();
  const macArch: "arm64" | "x64" =
    typeof navigator !== "undefined" && /intel|x86_64/i.test(navigator.userAgent) ? "x64" : "arm64";
  return platformDownloadAsset(version, platform, macArch);
}

function platformDownloadAsset(version: string, platform: PlatformKind, macArch: "arm64" | "x64"): string {
  return releaseAssetNameForChannel(version, desktopReleaseChannel(platform, macArch));
}

/** Writes one line to the desktop log file (and the relay, when it qualifies); no-op elsewhere. */
function nativeLog(level: "debug" | "info" | "warn" | "error", kind: string, msg: string, data?: Record<string, unknown>): void {
  if (!isTauri()) return;
  void tauriInvoke("log_write", { level, kind, msg, data: data ?? null }).catch(() => {});
}

const SOURCE_CACHE_KEY = "herdr-pocket-sources";

/** The last race's winner: the shared state folder in the desktop app (`sources.json`), localStorage elsewhere. */
async function readSourceCache(): Promise<unknown> {
  if (isTauri()) return tauriInvoke<unknown>("update_source_cache_read").catch(() => undefined);
  try {
    return JSON.parse(localStorage.getItem(SOURCE_CACHE_KEY) || "null");
  } catch {
    return undefined;
  }
}

async function writeSourceCache(cache: SourceCache): Promise<void> {
  if (isTauri()) {
    await tauriInvoke("update_source_cache_write", { cache }).catch(() => {});
    return;
  }
  try {
    localStorage.setItem(SOURCE_CACHE_KEY, JSON.stringify(cache));
  } catch {
    // A full storage only costs a race next time.
  }
}

export interface CachedSourceProbes {
  region?: Region;
  winner?: string;
  at?: number;
  probes: SourceProbe[];
}

export interface ProbeUpdateSourcesResult {
  region: Region;
  reason: RegionDecision["reason"];
  timeZone: string;
  recommendedOrder: string[];
  winner?: string;
  probes: SourceProbe[];
}

const FULL_PROBE_TIMEOUT_MS = 8000;
const DESKTOP_PROBE_TIMEOUT_MS = 8000;
const REMEMBERED_SOURCE_TIMEOUT_MS = 6000;

/** Reads cached `probes` and `winner` from `sources.json` (or localStorage outside Tauri). */
export async function readCachedSourceProbes(): Promise<CachedSourceProbes | null> {
  const raw = await readSourceCache();
  if (!raw || typeof raw !== "object") return null;
  const c = raw as Partial<SourceCache>;
  const probes = Array.isArray(c.probes)
    ? c.probes.filter(
        (p): p is SourceProbe =>
          Boolean(
            p &&
              typeof p === "object" &&
              typeof p.source === "string" &&
              typeof p.ok === "boolean" &&
              typeof p.ms === "number",
          ),
      )
    : [];
  if (!probes.length && typeof c.winner !== "string") return null;
  return {
    region: c.region === "cn" || c.region === "global" ? c.region : undefined,
    winner: typeof c.winner === "string" ? c.winner : undefined,
    at: typeof c.at === "number" ? c.at : undefined,
    probes,
  };
}

/** Region, own mirrors, and preferred source, in decideRegion's order: HERDR_POCKET_MIRROR, config.json, time zone. */
async function updateRegion(
  opts?: UpdateCheckOptions,
): Promise<{ decision: RegionDecision; mirrors: string[]; preferredSource: string }> {
  if (typeof opts === "string") {
    return {
      decision: { region: opts, reason: "config", timeZone: localTimeZone() },
      mirrors: [],
      preferredSource: "auto",
    };
  }
  let setting = opts?.setting;
  let mirrors = opts?.mirrors;
  let preferredSource = opts?.preferredSource;
  let env: string | undefined;
  if (isTauri()) {
    env = (await tauriInvoke<{ mirror?: string }>("update_env").catch(() => ({ mirror: undefined }))).mirror;
    if (setting === undefined || mirrors === undefined || preferredSource === undefined) {
      const file = await tauriInvoke<{
        raw?: { update?: { region?: unknown; mirrors?: unknown; preferredSource?: unknown } };
      }>("config_load").catch(() => null);
      const u = file?.raw?.update;
      if (setting === undefined && typeof u?.region === "string") setting = u.region;
      if (mirrors === undefined && Array.isArray(u?.mirrors)) {
        mirrors = u.mirrors.filter((m): m is string => typeof m === "string");
      }
      if (preferredSource === undefined && typeof u?.preferredSource === "string") {
        preferredSource = u.preferredSource;
      }
    }
  }
  const pref = resolvePreferredSource(preferredSource) !== undefined ? preferredSource! : "auto";
  if (opts?.region) {
    return {
      decision: { region: opts.region, reason: "config", timeZone: localTimeZone() },
      mirrors: mirrors ?? [],
      preferredSource: pref,
    };
  }
  return { decision: decideRegion({ env, setting }), mirrors: mirrors ?? [], preferredSource: pref };
}

/** The listing's text. In the desktop app natively: github.com's redirect carries no CORS headers. */
async function fetchListingOnce(url: string, signal: AbortSignal, timeoutMs: number): Promise<string> {
  if (!isTauri()) {
    const res = await fetch(url, { signal, cache: "no-store" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.text();
  }
  // The native request has its own timeout; an abort only stops waiting for it.
  return new Promise<string>((resolve, reject) => {
    const onAbort = () => reject(new Error("aborted"));
    if (signal.aborted) return onAbort();
    signal.addEventListener("abort", onAbort, { once: true });
    tauriInvoke<string>("update_fetch_sums", { url, timeoutMs }).then(
      (t) => { signal.removeEventListener("abort", onAbort); resolve(t); },
      (e: unknown) => { signal.removeEventListener("abort", onAbort); reject(new Error(errorText(e))); },
    );
  });
}
async function fetchListing(url: string, signal: AbortSignal, timeoutMs: number): Promise<string> {
  try { return await fetchListingOnce(url, signal, timeoutMs); } catch (e) {
    const alt = !signal.aborted ? alternateReleaseUrl(url) : null;
    if (alt) return fetchListingOnce(alt, signal, timeoutMs);
    throw e;
  }
}

interface ParsedReleaseSource {
  manifest?: ReleaseManifest;
  version: string;
  sums: Record<string, string>;
}

function parseManifestOrSums(text: string): ParsedReleaseSource | null {
  const manifest = parseReleaseManifest(text);
  if (manifest) {
    const sums: Record<string, string> = {};
    for (const entry of Object.values(manifest.channels)) {
      if (entry) for (const name of resolveAssetFileNameCandidates(entry)) sums[name] = entry.sha256;
    }
    return { manifest, version: manifest.releaseVersion, sums };
  }
  return releaseFromSums(text);
}

async function fetchSums(
  url: string,
  signal: AbortSignal,
  timeoutMs = DESKTOP_PROBE_TIMEOUT_MS,
): Promise<ParsedReleaseSource> {
  // A mirror that answers with an error page is not an answer.
  const parsed = parseManifestOrSums(await fetchListing(url, signal, timeoutMs));
  if (!parsed) throw new Error("not a release manifest or SHA256SUMS listing");
  return parsed;
}

async function fetchManifestOrSumsFromSource(
  source: string,
  signal: AbortSignal,
  timeoutMs = DESKTOP_PROBE_TIMEOUT_MS,
): Promise<ParsedReleaseSource> {
  const perReqTimeout = Math.max(3000, Math.min(timeoutMs, Math.floor(timeoutMs * 0.68)));
  const ctl = new AbortController();
  const onParentAbort = () => ctl.abort();
  if (signal.aborted) ctl.abort();
  else signal.addEventListener("abort", onParentAbort, { once: true });
  const t = setTimeout(() => ctl.abort(), perReqTimeout);
  try {
    return await fetchSums(sourceUrl(source, LATEST_MANIFEST_URL), ctl.signal, perReqTimeout);
  } catch (err) {
    if (signal.aborted) throw err;
    const fallbackCtl = new AbortController();
    const onParentFallbackAbort = () => fallbackCtl.abort();
    if (signal.aborted) fallbackCtl.abort();
    else signal.addEventListener("abort", onParentFallbackAbort, { once: true });
    const fallbackTimer = setTimeout(() => fallbackCtl.abort(), perReqTimeout);
    try {
      return await fetchSums(sourceUrl(source, LATEST_SUMS_URL), fallbackCtl.signal, perReqTimeout);
    } finally {
      clearTimeout(fallbackTimer);
      signal.removeEventListener("abort", onParentFallbackAbort);
    }
  } finally {
    clearTimeout(t);
    signal.removeEventListener("abort", onParentAbort);
  }
}

/** Every source at once; once one answers the others get the slack, then pickLowestLatency decides. */
async function raceSums(
  order: string[],
  pathUrl?: string,
): Promise<{
  winner?: string;
  version?: string;
  sums?: Record<string, string>;
  manifest?: ReleaseManifest;
  probes: SourceProbe[];
}> {
  const probes: SourceProbe[] = [];
  const results = new Map<string, ParsedReleaseSource>();
  const ctls = order.map(() => new AbortController());
  return new Promise((resolve) => {
    let done = false;
    let slack: ReturnType<typeof setTimeout> | undefined;
    const t0 = Date.now();
    const finish = () => {
      if (done) return;
      done = true;
      if (slack) clearTimeout(slack);
      ctls.forEach((c) => c.abort());
      for (const s of order) if (!probes.some((p) => p.source === s)) probes.push({ source: s, ok: false, ms: Date.now() - t0, error: "slower than the winner" });
      const winner = pickLowestLatency(probes, order);
      const picked = winner === undefined ? undefined : results.get(winner);
      resolve({ winner, version: picked?.version, sums: picked?.sums, manifest: picked?.manifest, probes });
    };
    if (!order.length) return finish();
    order.forEach((source, i) => {
      const ctl = ctls[i]!;
      const timer = setTimeout(() => ctl.abort(), DESKTOP_PROBE_TIMEOUT_MS);
      const started = Date.now();
      const req = pathUrl
        ? fetchSums(sourceUrl(source, pathUrl), ctl.signal, DESKTOP_PROBE_TIMEOUT_MS)
        : fetchManifestOrSumsFromSource(source, ctl.signal, DESKTOP_PROBE_TIMEOUT_MS);
      req.then(
        (r) => {
          clearTimeout(timer);
          if (done) return;
          results.set(source, r);
          probes.push({ source, ok: true, ms: Date.now() - started });
          if (probes.length === order.length) finish();
          else slack ??= setTimeout(finish, SOURCE_PROBE_SLACK_MS);
        },
        (e: unknown) => {
          clearTimeout(timer);
          if (done) return;
          const msg = ctl.signal.aborted ? `no answer within ${DESKTOP_PROBE_TIMEOUT_MS} ms` : e instanceof Error ? e.message : String(e);
          probes.push({ source, ok: false, ms: Date.now() - started, error: msg.slice(0, 160) });
          if (probes.length === order.length) finish();
        },
      );
    });
  });
}

/**
 * Probes every candidate source in parallel (3500 ms per source, without aborting runner-ups)
 * so all healthy mirrors report real ms latency, picks `pickLowestLatency`, and persists `sources.json`.
 */
export async function probeUpdateSources(opts?: UpdateCheckOptions): Promise<ProbeUpdateSourcesResult> {
  const { decision, mirrors } = await updateRegion(opts);
  const base = sourcePrefixes(decision.region, mirrors);
  const probes = await Promise.all(
    base.map(async (source): Promise<SourceProbe> => {
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), FULL_PROBE_TIMEOUT_MS);
      const started = Date.now();
      try {
        await fetchSums(sourceUrl(source, LATEST_SUMS_URL), ctl.signal, FULL_PROBE_TIMEOUT_MS);
        return { source, ok: true, ms: Date.now() - started };
      } catch (e) {
        const msg = ctl.signal.aborted
          ? `no answer within ${FULL_PROBE_TIMEOUT_MS} ms`
          : e instanceof Error
            ? e.message
            : String(e);
        return { source, ok: false, ms: Date.now() - started, error: msg.slice(0, 160) };
      } finally {
        clearTimeout(timer);
      }
    }),
  );
  const winner = pickLowestLatency(probes, base);
  if (winner !== undefined) {
    await writeSourceCache({
      region: decision.region,
      winner,
      at: Date.now(),
      probes,
    });
  }
  for (const p of probes) {
    nativeLog("debug", "update", "source latency probe", {
      source: sourceLabel(p.source),
      ok: p.ok,
      ms: p.ms,
      error: p.error,
    });
  }
  return {
    region: decision.region,
    reason: decision.reason,
    timeZone: decision.timeZone,
    recommendedOrder: base,
    winner,
    probes,
  };
}

/** Fetches SHA256SUMS for an explicit release tag when the cached latest mirror was stale. */
export async function fetchVersionSums(
  version: string,
  opts?: UpdateCheckOptions,
): Promise<Record<string, string> | null> {
  const { decision, mirrors, preferredSource } = await updateRegion(opts);
  const base = sourcePrefixes(decision.region, mirrors);
  const cached = cachedWinner(await readSourceCache(), decision.region, base);
  const taggedUrl = `https://github.com/${RELEASE_REPO}/releases/download/v${version.trim().replace(/^v/i, "")}/SHA256SUMS`;
  const race = await raceSums(orderWithPreferredSource(base, preferredSource, cached), taggedUrl);
  return race.sums ?? null;
}

/**
 * Fetches RELEASE-NOTES.md for a specific version through the fastest release source
 * (including Mainland China mirrors, avoiding GitHub API rate/network blocks).
 */
export async function fetchVersionReleaseNotes(
  version: string,
  opts?: UpdateCheckOptions,
): Promise<string | null> {
  const clean = version.trim().replace(/^v/i, "");
  if (!clean) return null;
  const { decision, mirrors, preferredSource } = await updateRegion(opts);
  const base = sourcePrefixes(decision.region, mirrors);
  const cached = cachedWinner(await readSourceCache(), decision.region, base);
  const rawUrl = `https://github.com/${RELEASE_REPO}/releases/download/v${clean}/RELEASE-NOTES.md`;
  for (const src of orderWithPreferredSource(base, preferredSource, cached)) {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), 3000);
    try {
      const text = await fetchListing(sourceUrl(src, rawUrl), ctl.signal, 3000);
      const trimmed = text.trim();
      if (trimmed && !/^\s*<(?:!doctype|html)\b/i.test(trimmed)) {
        return trimmed;
      }
    } catch {
      // Try next mirror or GitHub source
    } finally {
      clearTimeout(t);
    }
  }
  return null;
}

interface RelayLatestResponse {
  channel?: UpdateChannel;
  latest?: string;
  prerelease?: boolean;
  relayVersion?: string;
  manifest?: ReleaseManifest | null;
  notes?: string | null;
}

function cleanSemver(raw: string | undefined | null): string | null {
  return parseVersion(raw)?.raw ?? null;
}

async function fetchRelayLatest(
  relayServer?: string,
  channel: UpdateChannel = "stable",
  timeoutMs = 3500,
  forceRefresh = false,
): Promise<RelayLatestResponse | null> {
  const raw = relayServer?.trim().replace(/\/+$/, "");
  if (!raw || /^demo:/i.test(raw)) return null;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  const local = parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1";
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && local)) return null;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const params = new URLSearchParams();
    if (channel === "beta") params.set("channel", "beta");
    if (forceRefresh) params.set("refresh", "1");
    const qs = params.toString();
    const res = await fetch(`${raw}/v1/releases/latest${qs ? `?${qs}` : ""}`, { signal: ac.signal, cache: "no-store" });
    if (!res.ok) return null;
    const data = (await res.json().catch(() => null)) as RelayLatestResponse | null;
    return data && typeof data === "object" ? data : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchGithubReleasesListWeb(timeoutMs = 4500): Promise<GithubLatestRelease | null> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const reqInit: RequestInit = { signal: ac.signal, headers: { Accept: "application/vnd.github+json" }, cache: "no-store" };
    let res = await fetch(RELEASES_LIST_API_URL, reqInit);
    const altApi = (res.status === 404 || res.status === 410) ? alternateReleaseUrl(RELEASES_LIST_API_URL) : null;
    if (altApi) res = await fetch(altApi, reqInit);
    if (!res.ok) return null;
    const list = (await res.json().catch(() => null)) as Array<{
      tag_name?: string;
      html_url?: string;
      published_at?: string;
      body?: string;
      draft?: boolean;
      prerelease?: boolean;
      assets?: Array<{ name?: string; size?: number; browser_download_url?: string; digest?: string | null }>;
    }> | null;
    if (!Array.isArray(list)) return null;
    let best: GithubLatestRelease | null = null;
    for (const item of list) {
      if (!item || item.draft) continue;
      const ver = cleanSemver(item.tag_name);
      if (!ver) continue;
      if (!best || compareVersions(ver, best.version) > 0) {
        best = {
          version: ver,
          tagName: item.tag_name?.trim() || `v${ver}`,
          htmlUrl: item.html_url || `https://github.com/${RELEASE_REPO}/releases/tag/v${ver}`,
          publishedAt: item.published_at || "",
          body: item.body || "",
          assets: (item.assets ?? [])
            .filter((a): a is { name: string; size?: number; browser_download_url: string; digest?: string | null } =>
              Boolean(a?.name && a?.browser_download_url),
            )
            .map((a) => ({
              name: a.name,
              size: a.size ?? 0,
              browserDownloadUrl: a.browser_download_url,
              sha256: /^sha256:([0-9a-f]{64})$/i.exec(a.digest ?? "")?.[1]?.toLowerCase(),
            })),
        };
      }
    }
    return best;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchTaggedManifestOrSums(
  version: string,
  sources: string[],
  timeoutMs = 4500,
): Promise<{ source: string; version: string; sums: Record<string, string>; manifest?: ReleaseManifest } | null> {
  const clean = cleanSemver(version);
  if (!clean || !sources.length) return null;
  const manifestUrl = `https://github.com/${RELEASE_REPO}/releases/download/v${clean}/RELEASE-MANIFEST.json`;
  const sumsUrl = `https://github.com/${RELEASE_REPO}/releases/download/v${clean}/SHA256SUMS`;
  for (const src of sources) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeoutMs);
    try {
      const mRes = await fetchSums(sourceUrl(src, manifestUrl), ctl.signal, timeoutMs);
      if (mRes.manifest && compareVersions(mRes.manifest.releaseVersion, clean) >= 0) {
        return { source: src, ...mRes };
      }
    } catch {
      // Fallback to tagged SHA256SUMS on the same source before trying the next source
      const sCtl = new AbortController();
      const sTimer = setTimeout(() => sCtl.abort(), timeoutMs);
      try {
        const sRes = await fetchSums(sourceUrl(src, sumsUrl), sCtl.signal, timeoutMs);
        if (compareVersions(sRes.version, clean) >= 0) {
          return { source: src, ...sRes };
        }
      } catch {
        // try next source
      } finally {
        clearTimeout(sTimer);
      }
    } finally {
      clearTimeout(timer);
    }
  }
  return null;
}

/**
 * The newest release and where to download it. Region: HERDR_POCKET_MIRROR, then
 * `update.region`, then the time zone. When `update.preferredSource` pins `"direct"` or a
 * mirror prefix, that source is tried first (falling back to others if it fails). Otherwise
 * a remembered winner (24 h, shared via sources.json) is asked first unless `forceRace` is set;
 * GitHub Releases API is queried in parallel in the desktop app.
 */
export async function checkReleaseUpdate(opts?: UpdateCheckOptions): Promise<ReleaseUpdateInfo> {
  const optObj = typeof opts === "object" && opts !== null ? opts : undefined;
  const forceRace = Boolean(optObj?.forceRace);
  const updateChannel: UpdateChannel = normalizeUpdateChannel(optObj?.channel);
  const relayPromise = fetchRelayLatest(optObj?.relayServer, updateChannel, 3500, forceRace);
  const ghPromise: Promise<GithubLatestRelease | null> = isTauri()
    ? tauriInvoke<GithubLatestRelease>("update_fetch_github_latest", {
        timeoutMs: DESKTOP_PROBE_TIMEOUT_MS,
        channel: updateChannel,
      }).catch(() => null)
    : updateChannel === "beta"
      ? fetchGithubReleasesListWeb(DESKTOP_PROBE_TIMEOUT_MS)
      : Promise.resolve(null);

  const { decision, mirrors, preferredSource } = await updateRegion(opts);
  const base = sourcePrefixes(decision.region, mirrors);
  const explicitSource = resolvePreferredSource(preferredSource);
  const cached =
    explicitSource === undefined ? cachedWinner(await readSourceCache(), decision.region, base) : undefined;
  let source: string | undefined;
  let version: string | undefined;
  let sumsMap: Record<string, string> | undefined;
  let manifest: ReleaseManifest | undefined;
  let probes: SourceProbe[] | undefined;

  if (explicitSource !== undefined) {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), DESKTOP_PROBE_TIMEOUT_MS);
    const started = Date.now();
    try {
      const hit = await fetchManifestOrSumsFromSource(explicitSource, ctl.signal, DESKTOP_PROBE_TIMEOUT_MS);
      version = hit.version;
      sumsMap = hit.sums;
      manifest = hit.manifest;
      source = explicitSource;
      probes = [{ source: explicitSource, ok: true, ms: Date.now() - started }];
    } catch (e) {
      const msg = ctl.signal.aborted
        ? `no answer within ${DESKTOP_PROBE_TIMEOUT_MS} ms`
        : e instanceof Error
          ? e.message
          : String(e);
      probes = [{ source: explicitSource, ok: false, ms: Date.now() - started, error: msg.slice(0, 160) }];
      nativeLog("info", "update", "preferred source failed, falling back to race", {
        source: sourceLabel(explicitSource),
        error: msg,
      });
    } finally {
      clearTimeout(t);
    }
  } else if (!forceRace && cached !== undefined) {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), REMEMBERED_SOURCE_TIMEOUT_MS);
    try {
      const hit = await fetchManifestOrSumsFromSource(cached, ctl.signal, REMEMBERED_SOURCE_TIMEOUT_MS);
      version = hit.version;
      sumsMap = hit.sums;
      manifest = hit.manifest;
      source = cached;
    } catch (e) {
      nativeLog("info", "update", "remembered source failed, racing again", {
        source: sourceLabel(cached),
        error: (e as Error).message,
      });
    } finally {
      clearTimeout(t);
    }
  }
  if (version === undefined) {
    const raceOrder =
      explicitSource !== undefined ? base.filter((s) => s !== explicitSource) : withWinnerFirst(base, cached);
    const race = await raceSums(raceOrder);
    probes = probes ? [...probes, ...race.probes] : race.probes;
    for (const p of race.probes) {
      nativeLog("debug", "update", "source probe", { source: sourceLabel(p.source), ok: p.ok, ms: p.ms, error: p.error });
    }
    if (race.winner !== undefined && race.version !== undefined) {
      source = race.winner;
      version = race.version;
      sumsMap = race.sums;
      manifest = race.manifest;
      if (explicitSource === undefined) {
        await writeSourceCache({ region: decision.region, winner: source, at: Date.now(), probes });
      }
    }
  }

  const current = appVersion();
  const platform = detectPlatform();
  const macArch = platform === "macos" ? await detectMacArch() : "arm64";
  const channel = desktopReleaseChannel(platform, macArch);

  const [gh, relay] = await Promise.all([ghPromise, relayPromise]);
  let sawIneligiblePrerelease = false;
  if (version && !isReleaseEligibleForChannel(version, updateChannel)) {
    sawIneligiblePrerelease = true;
    version = undefined;
    sumsMap = undefined;
    manifest = undefined;
  }
  if (gh && !isReleaseEligibleForChannel(gh.version, updateChannel)) {
    sawIneligiblePrerelease = true;
  }
  if (relay?.latest && !isReleaseEligibleForChannel(relay.latest, updateChannel)) {
    sawIneligiblePrerelease = true;
  }
  const ghEligible = Boolean(gh && isReleaseEligibleForChannel(gh.version, updateChannel));
  const ghMatchedAsset = gh ? pickPreferredChannelAsset(gh.assets, channel, gh.version) : null;
  const ghHasPlatformAsset = Boolean(ghMatchedAsset);

  let newestHint: string | undefined;
  for (const cand of [
    cleanSemver(optObj?.minExpectedVersion),
    cleanSemver(relay?.latest),
    cleanSemver(relay?.relayVersion),
    ghEligible && (ghHasPlatformAsset || updateChannel === "beta") ? cleanSemver(gh?.version) : null,
    cleanSemver(version),
  ]) {
    if (cand && isReleaseEligibleForChannel(cand, updateChannel) && (!newestHint || compareVersions(cand, newestHint) > 0)) {
      newestHint = cand;
    }
  }

  // Bypass stale mirror /releases/latest caches whenever Relay, push hint, or GitHub API knows a newer tag.
  if (newestHint && (!version || compareVersions(newestHint, version) > 0)) {
    const relayManifest = relay?.manifest ? parseReleaseManifest(JSON.stringify(relay.manifest)) : null;
    if (
      relayManifest &&
      isReleaseEligibleForChannel(relayManifest.releaseVersion, updateChannel) &&
      compareVersions(relayManifest.releaseVersion, newestHint) >= 0
    ) {
      version = relayManifest.releaseVersion;
      manifest = relayManifest;
      sumsMap = Object.fromEntries(
        Object.values(relayManifest.channels)
          .filter((e): e is NonNullable<typeof e> => Boolean(e))
          .flatMap((e) => resolveAssetFileNameCandidates(e).map((name) => [name, e.sha256] as const)),
      );
      if (source === undefined) source = cached ?? base[0] ?? "";
    } else {
      const tagSources = orderWithPreferredSource(base, preferredSource, source ?? cached);
      const tagged = await fetchTaggedManifestOrSums(newestHint, tagSources);
      if (tagged && isReleaseEligibleForChannel(tagged.version, updateChannel)) {
        source = tagged.source;
        version = tagged.version;
        sumsMap = tagged.sums;
        manifest = tagged.manifest;
      }
    }
  }

  if (version === undefined) {
    if (gh && ghEligible) {
      version = gh.version;
      source = "";
    } else if (updateChannel === "stable" && sawIneligiblePrerelease) {
      // Upstream only returned a prerelease while stable channel is active: treat as up-to-date.
      version = current;
      source = source ?? "";
    } else {
      nativeLog("warn", "update", "no release source answered", { region: decision.region, sources: base.length });
      throw new Error("检查更新失败，GitHub 与镜像线路均未响应，请检查网络连接");
    }
  } else if (gh && ghEligible && ghHasPlatformAsset && compareVersions(gh.version, version) > 0) {
    // GitHub API has a newer release that actually ships this platform's installer.
    version = gh.version;
    sumsMap = undefined;
    manifest = undefined;
  }

  const chEntry = manifest ? resolveChannelFromManifest(manifest, channel) : null;
  const candidateVersion = manifest ? (chEntry?.version ?? current) : version;
  const resolvedEligible = isReleaseEligibleForChannel(candidateVersion, updateChannel);
  const resolvedVersion = resolvedEligible ? candidateVersion : current;
  const sumsHit = sumsMap ? (pickPreferredChannelAssetFromSums(sumsMap, channel, resolvedVersion) ?? pickPreferredChannelAssetFromSums(sumsMap, channel)) : null;
  const assetName = (chEntry ? resolvePreferredAssetFileName(chEntry) : undefined) ?? sumsHit?.fileName ?? (gh && gh.version === resolvedVersion ? ghMatchedAsset?.fileName : undefined) ?? platformDownloadAsset(resolvedVersion, platform, macArch);
  const rawUrl = `https://github.com/${RELEASE_REPO}/releases/download/v${resolvedVersion}/${assetName}`;

  const winner = source ?? "";
  nativeLog("info", "update", "release source chosen", {
    region: decision.region,
    reason: decision.reason,
    source: sourceLabel(winner),
    remembered: probes === undefined,
    latest: resolvedVersion,
    channel,
    updateChannel,
  });

  const orderedSources =
    explicitSource !== undefined && winner !== explicitSource
      ? withWinnerFirst(base, winner)
      : orderWithPreferredSource(base, preferredSource, winner);
  const altRawUrl = alternateReleaseUrl(rawUrl);
  const downloadUrls = Array.from(new Set([...orderedSources.map((s) => sourceUrl(s, rawUrl)), ...(altRawUrl ? orderedSources.map((s) => sourceUrl(s, altRawUrl)) : [])]));

  const ghMatch = gh && compareVersions(gh.version, resolvedVersion) === 0 ? gh : null;
  const ghAsset = ghMatch?.assets.find((a) => a.name === assetName);
  const sha256 = chEntry?.sha256 ?? sumsMap?.[assetName] ?? ghAsset?.sha256;
  const assetSize = chEntry?.size || ghAsset?.size || undefined;
  const assetConfirmed = manifest ? Boolean(chEntry) : sumsMap ? Boolean(sumsMap[assetName]) : Boolean(ghAsset);
  const hasUpdate = resolvedEligible && assetConfirmed && compareVersions(resolvedVersion, current) > 0;
  const relayNotes =
    relay?.notes && cleanSemver(relay.latest) === resolvedVersion
      ? relay.notes.trim()
      : "";
  const notes: ReleaseNotesInfo | null = ghMatch?.body
    ? { body: ghMatch.body, url: ghMatch.htmlUrl || `https://github.com/${RELEASE_REPO}/releases/tag/v${resolvedVersion}`, publishedAt: ghMatch.publishedAt }
    : relayNotes
      ? { body: relayNotes, url: `https://github.com/${RELEASE_REPO}/releases/tag/v${resolvedVersion}`, publishedAt: "" }
      : null;

  return {
    current,
    latest: resolvedVersion,
    hasUpdate,
    channel: updateChannel,
    prerelease: isPrereleaseVersion(resolvedVersion),
    pageUrl: ghMatch?.htmlUrl || `https://github.com/${RELEASE_REPO}/releases/tag/v${resolvedVersion}`,
    downloadUrl: sourceUrl(winner, rawUrl),
    assetName,
    downloadUrls,
    sha256,
    assetSize,
    notes,
    region: decision.region,
    regionReason: decision.reason,
    source: sourceLabel(winner),
    probes,
  };
}

export async function downloadAndStageUpdate(params: {
  version: string;
  assetName: string;
  urls: string[];
  expectedSha256: string;
}): Promise<StagedUpdateResult> {
  try { return await call<StagedUpdateResult>("update_download_and_stage", params); } catch (err) {
    const msg = errorText(err);
    if (/取消|cancel|正在下载|already/i.test(msg)) throw err;
    for (const altAsset of releaseAssetBrandAliases(params.assetName)) {
      const altUrls = params.urls.map((u) => (u.endsWith(`/${params.assetName}`) ? `${u.slice(0, -params.assetName.length)}${altAsset}` : u)).filter((u) => u.endsWith(`/${altAsset}`));
      if (!altUrls.length) continue;
      try { return await call<StagedUpdateResult>("update_download_and_stage", { ...params, assetName: altAsset, urls: altUrls }); } catch {}
    }
    throw err;
  }
}

export async function cancelUpdateDownload(): Promise<void> {
  if (!isTauri()) return;
  await tauriInvoke<boolean>("update_cancel_download").catch(() => false);
}

export function restartAndApplyUpdate(): Promise<void> {
  return call<void>("update_restart_and_apply");
}

export function onUpdateProgress(cb: (ev: UpdateProgressEvent) => void): () => void {
  return listenTauri<UpdateProgressEvent>("update://progress", cb);
}

/** Loads persisted workspace state JSON from `workspace-state.json` on Tauri desktop, else null. */
export async function loadWorkspaceStateRaw(): Promise<string | null> {
  if (!isTauri()) return null;
  try {
    const raw = await tauriInvoke<string | null>("workspace_state_load");
    return typeof raw === "string" && raw.length > 0 ? raw : null;
  } catch {
    return null;
  }
}

/** Atomically writes workspace state JSON to `workspace-state.json` on Tauri desktop. */
export async function saveWorkspaceStateRaw(raw: string): Promise<void> {
  if (!isTauri()) return;
  await tauriInvoke<void>("workspace_state_save", { raw });
}

// ---------------------------------------------------------------------------
// Desktop-only native features (src-tauri). Outside Tauri each call is a no-op, answers
// null/[] or rejects with a Chinese message, so web and HarmonyOS builds still work.
// ---------------------------------------------------------------------------

function rejectOutside(): Promise<never> {
  return Promise.reject(new Error("这个功能需要 Atmamis 桌面版"));
}

/** Subscribes to a Tauri event; returns an unsubscribe that is safe to call at any time. */
function listenTauri<T>(name: string, cb: (payload: T) => void): () => void {
  if (!isTauri()) return () => {};
  let off: (() => void) | null = null;
  let dead = false;
  void import("@tauri-apps/api/event").then(({ listen }) =>
    listen<T>(name, (e) => cb(e.payload)).then((un) => {
      if (dead) un();
      else off = un;
    }),
  );
  return () => {
    dead = true;
    off?.();
  };
}

function errorText(err: unknown): string {
  return typeof err === "string" ? err : (err as Error)?.message || String(err);
}

async function call<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  if (!isTauri()) return rejectOutside();
  try {
    return await tauriInvoke<T>(cmd, args);
  } catch (err) {
    throw new Error(errorText(err));
  }
}

// Built-in browser -----------------------------------------------------------------------------------

export interface BrowserRect { x: number; y: number; width: number; height: number }

export async function browserListPanels(): Promise<Array<{ id: string; zoom: number; url?: string }>> { return isTauri() ? call<{ id: string; zoom: number; url?: string }[]>("browser_list") : []; }
export async function browserPanelIds(): Promise<Set<string>> { return new Set((await browserListPanels()).map((p) => p.id)); }
export async function browserPanelZoom(id: string): Promise<number> { return (await browserListPanels()).find((p) => p.id === id)?.zoom ?? 1; }

export interface BrowserNavOp {
  url?: string;
  back?: true;
  forward?: true;
  reload?: true;
  stop?: true;
}

export type BrowserEvent =
  | { id: string; kind: "zoom"; zoom: number }
  | { id: string; kind: "zoom-step"; step: "in" | "out" | "reset" }
  | { id: string; kind: "hibernated"; reason?: string }
  | BrowserNavigationEvent;

interface BrowserNavigationEvent {
  id: string;
  kind: "url" | "title" | "loading" | "loaded" | "error" | "download" | "new_window";
  url?: string;
  title?: string;
  error?: string;
  /** download: finished and where the file went. */
  ok?: boolean;
  path?: string;
}

/** Creates panel `id` at `rect`; for an id that is already open it only shows and moves it (no reload). */
export function browserOpen(id: string, url: string, rect: BrowserRect): Promise<void> {
  return call("browser_open", { id, url, rect });
}

/** Resolves even when the panel is not open (yet): the UI calls this on every resize. */
export function browserSetBounds(id: string, rect: BrowserRect): Promise<void> {
  return isTauri() ? call<void>("browser_set_bounds", { id, rect }).catch(() => {}) : Promise.resolve();
}

export function browserNavigate(id: string, op: BrowserNavOp): Promise<void> {
  return call("browser_navigate", { id, op });
}

export function browserSetVisible(id: string, visible: boolean): Promise<void> {
  return isTauri() ? call<void>("browser_set_visible", { id, visible }).catch(() => {}) : Promise.resolve();
}

export function browserClose(id: string): Promise<void> {
  return isTauri() ? call<void>("browser_close", { id }).catch(() => {}) : Promise.resolve();
}

/** Captures a compact JPEG data-URL thumbnail (`data:image/jpeg;base64,...`) of an open native WebView panel. */
export function browserSnapshot(id: string): Promise<string | null> {
  return isTauri() ? call<string | null>("browser_snapshot", { id }).catch(() => null) : Promise.resolve(null);
}

export type BrowserGuestPinRect = BrowserRect;

export interface BrowserGuestPin {
  id: string;
  badge: number;
  selector: string;
  rectPage: BrowserGuestPinRect;
  isFixed?: boolean;
  commentPreview?: string;
  intent?: string;
  active?: boolean;
}

export interface BrowserGuestEvent {
  id: string;
  kind: "grab-hover" | "grab-pick" | "grab-cancel" | "pin-click";
  rect?: BrowserGuestPinRect;
  tagName?: string;
  selector?: string;
  viaContextMenu?: boolean;
  payload?: ElementGrabPayload;
  annotationId?: string;
}

export interface BrowserFindOptions {
  forward?: boolean;
  findNext?: boolean;
  matchCase?: boolean;
  clear?: boolean;
}

export interface BrowserFindResult { activeMatchOrdinal: number; matches: number }

/** Captures a full-resolution lossless PNG data URL (`data:image/png;base64,...`) of an open native WebView panel. */
export function browserCaptureScreenshot(id: string): Promise<string | null> {
  return isTauri() ? call<string | null>("browser_capture_screenshot", { id }).catch(() => null) : Promise.resolve(null);
}

/** Evaluates JavaScript in panel `id` and resolves to the JSON-serialized result. */
export function browserEval<T = unknown>(id: string, js: string): Promise<T> {
  return call<T>("browser_eval", { id, js });
}

/** Toggles isolated guest-page Element Grab / Annotate mode (`"off" | "grab" | "annotate"`). */
export function browserGrabSetMode(id: string, mode: "off" | "grab" | "annotate"): Promise<void> {
  return isTauri() ? call<void>("browser_grab_set_mode", { id, mode }) : Promise.resolve();
}

/** Syncs numbered design-annotation pins into panel `id`'s isolated guest overlay. */
export function browserPinsSync(id: string, pins: BrowserGuestPin[]): Promise<void> {
  return isTauri() ? call<void>("browser_pins_sync", { id, pins }).catch(() => {}) : Promise.resolve();
}

/** Sets zoom scale factor for panel `id` (clamped in Rust to `[0.25, 3.0]`). */
export function browserSetZoom(id: string, factor: number): Promise<void> {
  return isTauri() ? call<void>("browser_set_zoom", { id, factor }) : Promise.resolve();
}

/** Finds and highlights matches inside panel `id`, returning `{ activeMatchOrdinal, matches }`. */
export function browserFind(
  id: string,
  query: string,
  opts?: BrowserFindOptions,
): Promise<BrowserFindResult> {
  return isTauri()
    ? call<BrowserFindResult>("browser_find", { id, query, opts: opts ?? null })
    : Promise.resolve({ activeMatchOrdinal: 0, matches: 0 });
}

/** Applies per-panel color scheme (`"match" | "light" | "dark"`) via native appearance and CSS. */
export function browserSetColorScheme(id: string, scheme: "match" | "light" | "dark"): Promise<void> {
  return isTauri() ? call<void>("browser_set_color_scheme", { id, scheme }) : Promise.resolve();
}

/** Opens the native Web Inspector / DevTools window for browser panel `id`. */
export function browserOpenDevtools(id: string): Promise<void> {
  return isTauri() ? call<void>("browser_open_devtools", { id }) : Promise.resolve();
}

export interface HrpSkillTargetItem {
  harness: string;
  path: string;
  installed: boolean;
  upToDate: boolean;
}

export interface HrpIndexedPluginItem {
  id: string;
  cliName: string;
  prefix: string;
  enabled: boolean;
}

export interface HrpCliStatus {
  installed: boolean;
  atmaPath?: string | null;
  hrpPath: string | null;
  legacyPath: string | null;
  onPath: boolean;
  version: string | null;
  skillInstalledCount: number;
  skillTargets: HrpSkillTargetItem[];
  indexedPlugins: HrpIndexedPluginItem[];
}

export function hrpCliStatus(): Promise<HrpCliStatus | null> {
  return isTauri() ? call<HrpCliStatus>("hrp_cli_status").catch(() => null) : Promise.resolve(null);
}

export function hrpSkillAction(
  action: "install" | "sync" | "uninstall",
  harness?: string,
): Promise<HrpCliStatus | null> {
  return isTauri()
    ? call<HrpCliStatus>("hrp_skill_action", { action, harness: harness ?? null })
    : Promise.resolve(null);
}

/** Queries the real refresh rate (Hz) of the display hosting the desktop window (e.g. 60, 75, 120). */
export async function browserDisplayRefreshRate(): Promise<number> {
  if (!isTauri()) return 60;
  try {
    const hz = await call<number>("browser_display_refresh_rate");
    return typeof hz === "number" && Number.isFinite(hz) && hz >= 30 && hz <= 240 ? Math.round(hz) : 60;
  } catch {
    return 60;
  }
}

/** Subscribes to isolated guest push events (`grab-hover`, `grab-pick`, `grab-cancel`, `pin-click`). */
export function onBrowserGuestEvent(cb: (ev: BrowserGuestEvent) => void): () => void {
  return listenTauri<BrowserGuestEvent>("browser://guest-event", cb);
}

export function onBrowserEvent(cb: (e: BrowserEvent) => void): () => void {
  return listenTauri<BrowserEvent>("browser://event", cb);
}

/** Clears the built-in browser's cookies, cache and storage; resolves to the bytes they took. */
export function browserClearData(): Promise<number> {
  return isTauri() ? call<number>("browser_clear_data") : Promise.resolve(0);
}

/**
 * `persistent`: imported cookies and sign-ins survive a restart. `session` (macOS 11–13):
 * they last until the last browser tab closes. null outside the desktop app.
 */
export async function browserStoreKind(): Promise<"persistent" | "session" | null> {
  return isTauri() ? call<"persistent" | "session">("browser_store_kind").catch(() => null) : null;
}

export interface BrowserAiBridgePage extends BrowserSpacePageSummary {
  panelId: string;
}

export interface BrowserAiBridgeSpace extends Omit<BrowserSpaceSummary, "pages"> {
  pages: BrowserAiBridgePage[];
}

export interface BrowserAiBridgeState {
  enabled: boolean;
  backend: "desktop" | "cdp" | "none";
  spaces: BrowserAiBridgeSpace[];
  activeSpaceId?: string;
}

export interface BrowserAiCommand {
  kind: "open_space" | "finish_space";
  spaceId?: string;
  pageLabel?: string;
  panelId?: string;
  url?: string;
  statusText?: string;
  keep?: string[];
}

export async function browserAiState(): Promise<BrowserAiBridgeState | null> {
  return isTauri() ? call<BrowserAiBridgeState>("browser_ai_state").catch(() => null) : null;
}

export function browserSyncSpaces(spaces: BrowserAiBridgeSpace[], activeSpaceId: string | null): Promise<void> {
  return isTauri() ? call<void>("browser_sync_spaces", { spaces, activeSpaceId }).catch(() => {}) : Promise.resolve();
}

export function browserAiControl(
  spaceId: string,
  action: "takeover" | "resume" | "handoff" | "close_space",
  reason?: string,
): Promise<void> {
  return isTauri()
    ? call<void>("browser_ai_control", { spaceId, action, reason: reason ?? null }).catch(() => {})
    : Promise.resolve();
}

export function onBrowserAiState(cb: (s: BrowserAiBridgeState) => void): () => void {
  return listenTauri<BrowserAiBridgeState>("browser://ai-state", cb);
}

export function onBrowserAiCommand(cb: (cmd: BrowserAiCommand) => void): () => void {
  return listenTauri<BrowserAiCommand>("browser://ai-command", cb);
}

// Standalone CEF 158 native browser engine plugin ---------------------------------

export interface CefRuntimeInstallStatus {
  installed: boolean;
  running: boolean;
  source: "installed" | "dev" | "none";
  installDir: string;
  binaryPath?: string;
  engineVersion?: string;
  cefVersion?: string;
  chromiumVersion?: string;
  cdpPort?: number;
  cdpWsUrl?: string;
  downloading: boolean;
  progress: number;
  stage?: string;
  error?: string;
  nativeSurfaceSupported: boolean;
  /** Engine version this desktop build needs. */
  requiredEngineVersion?: string;
  /** The downloaded engine is older than this build needs; downloading again updates it. */
  needsUpdate?: boolean;
  /** True only when the CEF engine binary was built with proprietary H.264/HEVC/AAC codecs. */
  proprietaryCodecs?: boolean;
  /** Maximum offscreen frame rate supported by the CEF engine (e.g. 120). */
  maxFrameRate?: number;
}

export interface CefProgressEvent {
  downloading: boolean;
  progress: number;
  stage?: string;
  error?: string;
}

export interface CefTabSummary {
  tabId: string;
  spaceId: string;
  url: string;
  title: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  width: number;
  height: number;
  dpr: number;
  windowed: boolean;
  ephemeral: boolean;
  shmPath?: string;
  targetId?: string;
  frameSeq: number;
  /** Set on popup windows a page opened with `window.open`; they belong to that tab. */
  openerTabId?: string;
}

/**
 * The CEF tab a browser space's pane should show. hostd names the tab of each AI page `ai-<spaceId>-<page>`;
 * a tab the desktop opened itself is named after the space. Popup windows (`openerTabId`) are never the space's tab.
 */
export function pickSpaceCefTab<T extends Pick<CefTabSummary, "tabId" | "spaceId" | "openerTabId">>(
  tabs: T[],
  spaceId: string,
  activePage?: string,
): T | null {
  const own = tabs.filter((t) => !t.openerTabId);
  const pagePrefix = `ai-${spaceId}-`;
  return (
    (activePage ? own.find((t) => t.tabId === `${pagePrefix}${activePage}`) : undefined) ??
    own.find((t) => t.tabId === spaceId) ??
    own.find((t) => t.spaceId === spaceId) ??
    // hostd before v0.2.73 also wrote the page key into the tab's spaceId.
    own.find((t) => t.tabId.startsWith(pagePrefix)) ??
    null
  );
}

/** A page dialog (`alert` / `confirm` / `prompt` / leave-page) waiting for an answer. */
export interface CefJsDialogPrompt {
  id: number;
  kind: "jsDialog";
  dialogType: "alert" | "confirm" | "prompt" | "beforeunload";
  origin?: string;
  message: string;
  defaultText?: string;
  isReload?: boolean;
}

export interface CefDownload {
  id: number;
  tabId: string;
  url: string;
  name: string;
  path: string;
  receivedBytes: number;
  totalBytes: number;
  /** `-1` while the size is unknown. */
  percent: number;
  state: "progress" | "complete" | "canceled" | "interrupted";
}

export interface CefTabUiState {
  uiSeq: number;
  cursor: number;
  prompt: (Record<string, unknown> & { id: number; kind: string }) | null;
  downloads: CefDownload[];
}

export interface CefResolvePrompt {
  id: number;
  cancel?: boolean;
  accept?: boolean;
  text?: string;
}

export interface CefCreateTabRequest {
  tabId?: string;
  spaceId?: string;
  url?: string;
  width?: number;
  height?: number;
  dpr?: number;
  frameRate?: number;
  windowed?: boolean;
  ephemeral?: boolean;
}

export interface CefNavigateTabRequest {
  url?: string;
  back?: boolean;
  forward?: boolean;
  reload?: boolean;
  stop?: boolean;
}

export async function cefEngineStatus(): Promise<CefRuntimeInstallStatus | null> {
  return isTauri() ? call<CefRuntimeInstallStatus>("cef_engine_status").catch(() => null) : null;
}

export function cefEngineStart(): Promise<CefRuntimeInstallStatus> {
  return call<CefRuntimeInstallStatus>("cef_engine_start");
}

export function cefEngineStop(): Promise<CefRuntimeInstallStatus> {
  return call<CefRuntimeInstallStatus>("cef_engine_stop");
}

export function cefEngineInstall(version?: string, force?: boolean): Promise<CefRuntimeInstallStatus> {
  return call<CefRuntimeInstallStatus>("cef_engine_install", { version: version ?? null, force: force ?? null });
}

export function cefEngineCancelInstall(): Promise<void> {
  return isTauri() ? call<void>("cef_engine_cancel_install").catch(() => {}) : Promise.resolve();
}

export function cefEngineUninstall(clearProfile = false): Promise<CefRuntimeInstallStatus> {
  return call<CefRuntimeInstallStatus>("cef_engine_uninstall", { clearProfile });
}

export function onCefProgress(cb: (ev: CefProgressEvent) => void): () => void {
  return listenTauri<CefProgressEvent>("cef://progress", cb);
}

export function cefTabList(): Promise<CefTabSummary[]> {
  return isTauri() ? call<CefTabSummary[]>("cef_tab_list") : Promise.resolve([]);
}

export function cefTabCreate(req: CefCreateTabRequest): Promise<CefTabSummary> {
  return call<CefTabSummary>("cef_tab_create", { req });
}

export function cefTabNavigate(tabId: string, op: CefNavigateTabRequest): Promise<CefTabSummary> {
  return call<CefTabSummary>("cef_tab_navigate", { tabId, op });
}

export function cefTabResize(tabId: string, width: number, height: number, dpr?: number): Promise<CefTabSummary> {
  return call<CefTabSummary>("cef_tab_resize", { tabId, width, height, dpr: dpr ?? null });
}

export function cefTabInput(tabId: string, event: Record<string, unknown>): Promise<void> {
  return isTauri() ? call<void>("cef_tab_input", { tabId, event }).catch(() => {}) : Promise.resolve();
}

export function cefTabPopout(tabId: string): Promise<CefTabSummary> {
  return call<CefTabSummary>("cef_tab_popout", { tabId });
}

export function cefTabClose(tabId: string): Promise<void> {
  return isTauri() ? call<void>("cef_tab_close", { tabId }).catch(() => {}) : Promise.resolve();
}

/** Reads the tab's UI state; `claim` keeps its open prompt from being cancelled as unseen. */
export function cefTabUi(tabId: string, claim = false): Promise<CefTabUiState | null> {
  return isTauri() ? call<CefTabUiState>("cef_tab_ui", { tabId, claim }).catch(() => null) : Promise.resolve(null);
}

export function cefTabUiResolve(tabId: string, body: CefResolvePrompt): Promise<void> {
  return call<void>("cef_tab_ui_resolve", { tabId, body });
}

export function cefTabDevtools(tabId: string): Promise<void> {
  return call<void>("cef_tab_devtools", { tabId });
}

/** Evaluates JavaScript in standalone CEF tab `id` and resolves to the JSON-serialized result. */
export function cefTabEval<T = unknown>(id: string, js: string): Promise<T> {
  return call<T>("cef_tab_eval", { id, js });
}

/** Sets zoom scale factor for standalone CEF tab `id` (clamped in Rust to `[0.25, 3.0]`). */
export function cefTabSetZoom(id: string, factor: number): Promise<void> {
  return isTauri() ? call<void>("cef_tab_set_zoom", { id, factor }).catch(() => {}) : Promise.resolve();
}

export function onCefDialog(cb: (ev: { tabId: string; prompt: CefJsDialogPrompt | null }) => void): () => void {
  return listenTauri("cef://dialog", cb);
}

export function onCefDownloads(cb: (ev: { tabId: string; downloads: CefDownload[] }) => void): () => void {
  return listenTauri("cef://downloads", cb);
}

export function cefTabFramePng(tabId: string): Promise<string> {
  return call<string>("cef_tab_frame_png", { tabId });
}

export function cefSurfaceAttach(tabId: string, shmPath: string, rect: BrowserRect): Promise<boolean> {
  return isTauri() ? call<boolean>("cef_surface_attach", { tabId, shmPath, rect }) : Promise.resolve(false);
}

export function cefSurfaceSetBounds(tabId: string, rect: BrowserRect): Promise<void> {
  return isTauri() ? call<void>("cef_surface_set_bounds", { tabId, rect }).catch(() => {}) : Promise.resolve();
}

export function cefSurfaceSetVisible(tabId: string, visible: boolean): Promise<void> {
  return isTauri() ? call<void>("cef_surface_set_visible", { tabId, visible }).catch(() => {}) : Promise.resolve();
}

export function cefSurfaceDetach(tabId: string): Promise<void> {
  return isTauri() ? call<void>("cef_surface_detach", { tabId }).catch(() => {}) : Promise.resolve();
}

export interface CefCookieImportRequest extends CookieImportRequest {
  /** Optional ephemeral CEF space ID so cookies stay isolated inside its RequestContext. */
  spaceId?: string;
}

export async function importCookiesToCef(req: CefCookieImportRequest): Promise<CookieImportResult> {
  const { browser, profile } = splitSource(req.sourceId);
  const normalized = (req.domains ?? []).map((d) => d.trim()).filter(Boolean);
  const domains = normalized.length > 0 ? normalized : ["*"];
  const spaceId = req.spaceId?.trim() || undefined;
  const r = await call<RawImportResult>("cef_cookies_import", {
    browser,
    profile,
    domains,
    includeSession: req.includeSession ?? true,
    ...(spaceId ? { spaceId } : {}),
  });
  return toCookieImportResult(r, domains);
}

// Cookie import from installed browsers --------------------------------------------

export type CookieBrowser =
  | "chrome"
  | "edge"
  | "brave"
  | "arc"
  | "chromium"
  | "vivaldi"
  | "chrome-canary"
  | "comet"
  | "helium"
  | "dia"
  | "tabbit"
  | "firefox"
  | "safari";

export interface CookieSource {
  /** `<browser>:<profile folder>`, what listCookieDomains / importCookies take. */
  id: string;
  browser: CookieBrowser;
  /** "Google Chrome · 个人" */
  label: string;
  /** The profile's display name. */
  profile: string;
  importable: boolean;
  /** Chinese: the Keychain prompt to expect, quit the browser first, why it cannot be imported. */
  note?: string;
  /** Permission page that would unlock it (Safari: `fullDiskAccess`). */
  settings?: "fullDiskAccess";
}

interface RawCookieSource {
  id: CookieBrowser;
  name: string;
  profiles: Array<{ id: string; name: string }>;
  importable: boolean;
  note?: string;
}

/** Installed browsers and their profiles. Reads folder names only: nothing is decrypted, no prompt. */
export async function listCookieSources(): Promise<CookieSource[]> {
  if (!isTauri()) return [];
  const raw = await call<RawCookieSource[]>("cookie_sources").catch(() => [] as RawCookieSource[]);
  const out: CookieSource[] = [];
  for (const s of raw) {
    const needsFda = s.id === "safari" && !s.importable ? "fullDiskAccess" : undefined;
    if (!s.profiles.length) {
      out.push({ id: `${s.id}:`, browser: s.id, label: s.name, profile: "", importable: s.importable, note: s.note, settings: needsFda });
      continue;
    }
    for (const p of s.profiles) {
      out.push({
        id: `${s.id}:${p.id}`,
        browser: s.id,
        label: s.profiles.length > 1 ? `${s.name} · ${p.name}` : s.name,
        profile: p.name,
        importable: s.importable,
        note: s.note,
        ...(needsFda ? { settings: needsFda } : {}),
      });
    }
  }
  return out;
}

function splitSource(sourceId: string): { browser: string; profile: string } {
  const at = sourceId.indexOf(":");
  if (at <= 0 || at === sourceId.length - 1) throw new Error("请选择一个浏览器档案");
  return { browser: sourceId.slice(0, at), profile: sourceId.slice(at + 1) };
}

/** Sites with cookies in that profile, most cookies first. Counts only, no values. */
export async function listCookieDomains(sourceId: string): Promise<Array<{ domain: string; count: number }>> {
  const { browser, profile } = splitSource(sourceId);
  return call("cookie_domains", { browser, profile });
}

export interface CookieImportRequest {
  sourceId: string;
  /** Sites to bring over (a host such as `github.com` also takes its subdomains). Defaults to `["*"]` (every site). */
  domains?: string[];
  /** Also session cookies (no expiry). Default true. */
  includeSession?: boolean;
}

export interface CookieFileImportRequest {
  file: true;
  /** Optional explicit JSON file path; when omitted the native file dialog opens. */
  path?: string;
  /** Also session cookies (no expiry). Default true. */
  includeSession?: boolean;
  /** Optional local AI Chromium space ID to target. */
  spaceId?: string;
  /** Optional CEF CookieManager direct injection flag. */
  useCefDirect?: boolean;
}

export interface CookieImportResult {
  imported: number;
  /** Expired, session (unless asked for), app-bound and undecryptable ones. */
  skipped: number;
  domains: string[];
  /** Actual distinct site count imported (accurate even for wildcard `["*"]` full imports). */
  domainCount?: number;
  warnings: Array<{ code: "app_bound" | "session" | "expired" | "other"; count: number }>;
  /** Chinese summary from the importer, when there is something to say. */
  note?: string;
}

interface RawImportResult {
  imported: number;
  expired: number;
  session: number;
  appBound: number;
  failed: number;
  domains: number;
  note?: string;
}

function toCookieImportResult(r: RawImportResult, requestedDomains: string[]): CookieImportResult {
  const warnings: CookieImportResult["warnings"] = [];
  if (r.appBound) warnings.push({ code: "app_bound", count: r.appBound });
  if (r.session) warnings.push({ code: "session", count: r.session });
  if (r.expired) warnings.push({ code: "expired", count: r.expired });
  if (r.failed) warnings.push({ code: "other", count: r.failed });
  const domainCount =
    typeof r.domains === "number" && Number.isFinite(r.domains) && r.domains >= 0
      ? r.domains
      : requestedDomains.filter((d) => d !== "*").length;
  return {
    imported: r.imported,
    skipped: r.expired + r.session + r.appBound + r.failed,
    domains: requestedDomains,
    domainCount,
    warnings,
    note: r.note,
  };
}

/**
 * Copies cookies from an installed browser (or a JSON cookie file) into the built-in browser.
 * Defaults to a full multi-domain import (`["*"]`, `includeSession: true`) without requiring an open tab.
 * macOS asks once for the browser's Keychain item; Windows needs the browser quit.
 */
export async function importCookies(req: CookieImportRequest | CookieFileImportRequest): Promise<CookieImportResult> {
  if ("file" in req) {
    const r = await call<RawImportResult>("cookie_import_file", {
      path: req.path,
      includeSession: req.includeSession ?? true,
      spaceId: req.spaceId,
      useCefDirect: req.useCefDirect,
    });
    return toCookieImportResult(r, ["*"]);
  }
  const { browser, profile } = splitSource(req.sourceId);
  const normalized = (req.domains ?? []).map((d) => d.trim()).filter(Boolean);
  const domains = normalized.length > 0 ? normalized : ["*"];
  const r = await call<RawImportResult>("cookie_import", {
    browser,
    profile,
    domains,
    includeSession: req.includeSession ?? true,
  });
  return toCookieImportResult(r, domains);
}

export interface CdpCookieInjectRequest extends CookieImportRequest {
  spaceId: string;
  sourceLabel?: string;
}

/**
 * Injects browser cookies strictly from Rust directly into a local AI Chromium space over
 * the authenticated `127.0.0.1` loopback hostd bridge. Plaintext cookie values never enter JS.
 */
export async function injectCookiesToLocalCdpSpace(
  req: CdpCookieInjectRequest,
): Promise<CookieImportResult> {
  const { browser, profile } = splitSource(req.sourceId);
  const normalized = (req.domains ?? []).map((d) => d.trim()).filter(Boolean);
  const domains = normalized.length > 0 ? normalized : ["*"];
  if (!req.spaceId?.trim()) throw new Error("缺少目标浏览器空间 ID");
  const r = await call<RawImportResult>("cookie_inject_cdp", {
    browser,
    profile,
    domains,
    includeSession: req.includeSession ?? true,
    spaceId: req.spaceId.trim(),
    sourceLabel: req.sourceLabel?.trim() || undefined,
  });
  return toCookieImportResult(r, domains);
}

export type AutoCookieTarget = "native" | "cef" | "cdp";

export type CookieAutoSyncBackendStatus =
  | "synced"
  | "unchanged"
  | "disabled"
  | "no_source"
  | "needs_panel"
  | "permission_denied"
  | "source_locked"
  | "error";

export interface CookieSourceFingerprint {
  sourceId: string;
  browser: string;
  profile: string;
  label: string;
  fingerprint: string;
  latestMtimeMs: number;
}

export interface CookieAutoSyncRequest {
  target: AutoCookieTarget;
  spaceId?: string;
  preferredSource?: string;
  lastFingerprint?: string | null;
  interactive?: boolean;
  reloadPanels?: boolean;
  targetUrl?: string;
}

export interface CookieAutoSyncResponse {
  status: CookieAutoSyncBackendStatus;
  sourceId?: string;
  sourceLabel?: string;
  fingerprint?: string;
  imported?: number;
  domains?: number;
  skipped?: number;
  unchanged?: number;
  durationMs?: number;
  chunks?: number;
  reason?: string;
}

/**
 * Cheap metadata-only fingerprint over Chrome/browser Cookies, Cookies-wal, and Cookies-journal.
 * Never copies SQLite databases and never touches OS Keychain / DPAPI.
 */
export async function cookieSourceFingerprint(
  preferred?: string,
): Promise<CookieSourceFingerprint | null> {
  if (!isTauri()) return null;
  const pref = preferred?.trim() || undefined;
  const res = await call<CookieSourceFingerprint | null>("cookie_source_fingerprint", {
    preferred: pref ?? null,
  });
  return res ?? null;
}

/**
 * Runs a full automatic cookie sync strictly inside Rust against the chosen local engine target.
 * Plaintext cookie values never enter JS.
 */
export async function cookieAutoSync(req: CookieAutoSyncRequest): Promise<CookieAutoSyncResponse> {
  if (!isTauri()) {
    return { status: "disabled", reason: "仅桌面端支持自动同步本机浏览器登录态" };
  }
  const spaceId = req.target === "native" ? undefined : req.spaceId?.trim() || undefined;
  const preferredSource = req.preferredSource?.trim() || "auto";
  return call<CookieAutoSyncResponse>("cookie_auto_sync", {
    target: req.target,
    spaceId: spaceId ?? null,
    preferredSource,
    lastFingerprint: req.lastFingerprint ?? null,
    interactive: Boolean(req.interactive),
    reloadPanels: Boolean(req.reloadPanels),
    ...(req.targetUrl ? { targetUrl: req.targetUrl } : {}),
  });
}

// Xiaoyang wake hotkey & live call HUD ---------------------------------------------------------------

/** voice_status in src-tauri/src/voice/mod.rs. */
export interface VoiceRuntime {
  /** This build supports global wake hotkey (macOS and Windows). */
  supported: boolean;
  enabled: boolean;
  hotkey: string;
  kind?: "accelerator" | "modifier";
  /** The hotkey is live. */
  registered: boolean;
  /** Why it is not live (syntax, taken by another app, permission), in Chinese. */
  error?: string;
  warning?: string;
  /** Grant this first (`inputMonitoring`; macOS Accessibility also satisfies it). */
  needsPermission?: "inputMonitoring";
  phase: "idle" | "connecting" | "active";
  lastError?: string;
}

export interface VoiceCallCommand {
  action: "start" | "hangup" | "toggle-mute";
  showHud?: boolean;
  seq?: number;
}

export interface VoiceCallMicEvent {
  pcmBase64: string;
  level: number;
}

export interface VoiceHudSyncState {
  state: "connecting" | "active" | "error";
  open?: boolean;
  seq?: number;
  phase?: "idle" | "thinking" | "speaking";
  muted?: boolean;
  level?: number;
  startedAt?: number | null;
  task?: string | null;
  caption?: string;
  dspBadge?: string | null;
  message?: string;
}

export interface HotkeyCheck {
  ok: boolean;
  kind?: "accelerator" | "modifier";
  error?: string;
  warning?: string;
  needsPermission?: "inputMonitoring";
}

export async function getVoiceRuntime(): Promise<VoiceRuntime | null> {
  return isTauri() ? call<VoiceRuntime>("voice_status").catch(() => null) : null;
}

export function onVoiceRuntimeState(cb: (s: VoiceRuntime) => void): () => void {
  return listenTauri<VoiceRuntime>("voice://state", cb);
}

export function onVoiceError(cb: (e: { message: string }) => void): () => void {
  return listenTauri<{ message: string }>("voice://error", cb);
}

export function onVoiceCallCommand(cb: (cmd: VoiceCallCommand) => void): () => void {
  return listenTauri<VoiceCallCommand>("voice://call-command", cb);
}

export function onVoiceCallMic(cb: (ev: VoiceCallMicEvent) => void): () => void {
  return listenTauri<VoiceCallMicEvent>("voice-call://mic", cb);
}

/** Can `hotkey` be used (syntax, taken by another app, permission)? Does not change the setting. */
export async function checkHotkey(hotkey: string): Promise<HotkeyCheck> {
  return call("voice_check_hotkey", { hotkey });
}

/** Re-reads config.json and retries the hotkey (after a permission was granted). */
export function voiceReload(): Promise<boolean> {
  return isTauri() ? call<boolean>("voice_reload") : Promise.resolve(false);
}

export function voiceCallMicStart(): Promise<void> {
  return call<void>("voice_call_mic_start");
}

export function voiceCallMicStop(): Promise<void> {
  return isTauri() ? call<void>("voice_call_mic_stop").catch(() => {}) : Promise.resolve();
}

export function voiceCallMicSetMuted(muted: boolean): Promise<void> {
  return isTauri() ? call<void>("voice_call_mic_set_muted", { muted }).catch(() => {}) : Promise.resolve();
}

export function voiceHudSync(state: VoiceHudSyncState): Promise<void> {
  return isTauri() ? call<void>("voice_hud_sync", { state }).catch(() => {}) : Promise.resolve();
}

export function voiceHudHide(): Promise<void> {
  return isTauri() ? call<void>("voice_hud_hide").catch(() => {}) : Promise.resolve();
}

// Error logging ----------------------------------------------------------------------------------------

let errorLoggingInstalled = false;

/** Sends uncaught errors and unhandled rejections to the desktop log (redacted there). Call once at startup. */
export function installErrorLogging(): void {
  if (errorLoggingInstalled || typeof window === "undefined") return;
  errorLoggingInstalled = true;
  let windowStart = Date.now();
  let windowCount = 0;
  let lastSig = "";
  const send = (
    kind: string,
    msg: string,
    data: Record<string, unknown>,
    level: "error" | "warn" | "debug" = "error",
  ) => {
    if (level === "debug") {
      // Expected fallbacks never consume the error budget below.
      logger.debug(kind, msg.slice(0, 500), data);
      return;
    }
    const now = Date.now();
    if (now - windowStart > 60_000) {
      windowStart = now;
      windowCount = 0;
    }
    const sig = `${kind}:${msg}`;
    if (sig === lastSig && windowCount > 3) return;
    if (++windowCount > 30) return;
    lastSig = sig;
    if (level === "warn") logger.warn(kind, msg.slice(0, 500), data);
    else logger.error(kind, msg.slice(0, 500), data);
  };
  window.addEventListener(
    "error",
    (e) => {
      const target = e.target as HTMLElement | null;
      if (e instanceof ErrorEvent || !target || target === (window as unknown as EventTarget)) {
        if (isActionErrorReporterActive() || hasGlobalErrorEventBeenHandled(e)) return;
        send("app.js", e.message || "script error", {
          source: e.filename ? e.filename.replace(/^.*\/(?=[^/]+$)/, "") : undefined,
          line: e.lineno,
          col: e.colno,
          stack: e.error instanceof Error ? e.error.stack : undefined,
        });
      } else {
        const tag = target.tagName?.toLowerCase() || "element";
        const src = (target as HTMLImageElement | HTMLScriptElement).src || "";
        const optional = Boolean(target.closest?.(`[${OPTIONAL_IMAGE_ATTR}]`));
        send(
          "app.resource",
          `failed to load <${tag}>`,
          { tag, src: src.slice(0, 180), ...(optional ? { optional: true } : {}) },
          resourceErrorLevel(src, optional),
        );
      }
    },
    true,
  );
  window.addEventListener("unhandledrejection", (e) => {
    if (isBenignMonacoCanceledRejection(e.reason)) { e.preventDefault(); return; }
    if (isActionErrorReporterActive() || hasGlobalErrorEventBeenHandled(e)) return;
    const r = e.reason as { message?: string; name?: string; stack?: string } | string | undefined;
    send("app.js", typeof r === "string" ? r : r?.message || "unhandled rejection", {
      name: typeof r === "object" ? r?.name : undefined,
      stack: typeof r === "object" ? r?.stack : undefined,
    });
  });
}
