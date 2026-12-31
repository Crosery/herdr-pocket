/**
 * In-app update from GitHub Releases. Checks the latest release at most every 30 minutes,
 * downloads its APK with progress and hands it to the system installer. Network trouble,
 * GitHub's rate limit and a release without an APK all stay quiet unless the person asked.
 * Demo mode never calls GitHub.
 *
 * In mainland China (by the phone's time zone) GitHub is slow or out of reach, so the
 * release's SHA256SUMS and APK come through a mirror first, GitHub after; elsewhere it is
 * the other way round. A download is checked against SHA256SUMS whichever way it came.
 *
 * Android only: releases ship an APK. An iOS app is not installed from inside an app,
 * so on iOS nothing is checked or downloaded (`updatesSupported`).
 */
import { Linking, Platform } from "react-native";
import Constants from "expo-constants";
import { create } from "zustand";
import {
  LATEST_MANIFEST_URL,
  LATEST_SUMS_URL,
  RELEASES_LIST_API_URL,
  RELEASE_REPO,
  allReleaseSources,
  alternateReleaseUrl,
  compareVersions,
  inMainlandChina,
  isPrereleaseVersion,
  isReleaseEligibleForChannel,
  normalizeUpdateChannel,
  parseReleaseManifest,
  parseVersion,
  pickPreferredChannelAssetFromSums,
  releaseAssetBrandAliases,
  releaseAssetUrl,
  releaseFromSums,
  releaseSources,
  type UpdateChannel,
} from "@herdr-pocket/protocol";
import { PocketNative } from "../../modules/pocket-native";
import { isMockServer } from "./mockFlag";
import { useSettings, type ReleaseInfo } from "./store";
import { applog } from "./applog";
import {
  activeMobileUpdateChannel,
  buildRelayLatestUrl,
  manifestToAndroidRelease,
  manifestToIosRelease,
  resolveAppBuild,
  resolveInstalledMobileVersion,
  selectAndroidReleaseFromGithubList,
  selectIosReleaseFromGithubList,
  shortReleaseNotes,
  shouldAcceptMobilePushNotification,
  type GithubReleaseListItem,
} from "./updateChannel";
import { openIosTestFlightApp } from "./iosTestFlightUpdate";

export { resolveAppBuild };

export type UpdatePhase = "idle" | "checking" | "latest" | "available" | "downloading" | "ready" | "permission" | "conflict";

export type UpdateConflictKind = "signature_mismatch" | "downgrade" | "invalid_apk" | "installer_error";

interface UpdateState {
  phase: UpdatePhase;
  /** 0..1 while downloading. */
  progress: number;
  /** The downloaded APK, once it is there. */
  path: string | null;
  /** Version belonging to `path` so a newer release supersedes a staged old APK. */
  downloadedVersion: string | null;
  /** Non-null when pre-install verification detects a signature/version conflict or installer refusal. */
  conflict: UpdateConflictKind | null;
  /** One quiet line for the settings row; null for the default wording. */
  note: string | null;
}

export const useUpdate = create<UpdateState>()(() => ({
  phase: "idle",
  progress: 0,
  path: null,
  downloadedVersion: null,
  conflict: null,
  note: null,
}));

/** In-app APK download & install: Android only. iOS checks updates and launches TestFlight directly. */
export const updatesSupported = Platform.OS === "android";
const isIosTestFlightPlatform = () => Platform.OS === "ios";
const canCheckUpdates = () => updatesSupported || isIosTestFlightPlatform();

const CHECK_EVERY_MS = 30 * 60_000;
const set = (patch: Partial<UpdateState>) => useUpdate.setState(patch);

/** The installed version (preserving `-beta.N` even when iOS CFBundleShortVersionString strips it). */
export function currentVersion(): string {
  return resolveInstalledMobileVersion({
    nativeVersion: PocketNative?.appVersion?.(),
    expoVersion: Constants.expoConfig?.version,
    buildNumber: currentBuild(),
  });
}

/** The installed native build identifier (iOS CFBundleVersion / Android versionCode), or undefined in web/test runtimes. */
export function currentBuild(): string | undefined {
  const constantsAny = Constants as unknown as {
    nativeBuildVersion?: string | null;
    expoConfig?: { ios?: { buildNumber?: string }; android?: { versionCode?: number } };
  };
  return resolveAppBuild({
    nativeBuild: PocketNative?.appBuild?.(),
    expoNativeBuild: constantsAny?.nativeBuildVersion,
    iosBuildNumber: constantsAny?.expoConfig?.ios?.buildNumber,
    androidVersionCode: constantsAny?.expoConfig?.android?.versionCode,
    platformOs: Platform?.OS,
  });
}

/** Active mobile update channel (`"beta"` if opted in or running a pre-release build, else `"stable"`). */
export function currentUpdateChannel(): UpdateChannel {
  return activeMobileUpdateChannel(useSettings.getState().updateChannel, currentVersion());
}

/** The newer release, if one is known. */
export function useNewRelease(): ReleaseInfo | null {
  const r = useSettings((s) => s.updateRelease);
  return r && r.url && compareVersions(r.version, currentVersion()) > 0 ? r : null;
}

type Latest = { kind: "release"; release: ReleaseInfo } | { kind: "none" } | { kind: "unknown"; why: "offline" | "limited" | "missing" };

/** `fetch` that gives up after `ms`. */
async function fetchWithin(url: string, ms: number, init: RequestInit = {}): Promise<Response> {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), ms);
  try {
    return await fetch(url, { ...init, signal: abort.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function fetchRelayLatest(
  server?: string,
  channel: UpdateChannel = "stable",
): Promise<{ latest?: string; manifest?: unknown; notes?: string } | null> {
  const base = server?.trim().replace(/\/+$/, "");
  if (!base || isMockServer(base) || !/^https?:\/\//i.test(base)) return null;
  try {
    const res = await fetchWithin(buildRelayLatestUrl(base, channel), 3500, { headers: { "Cache-Control": "no-cache" } });
    if (!res.ok) return null;
    const json = (await res.json().catch(() => null)) as { latest?: string; manifest?: unknown; notes?: string } | null;
    return json && typeof json === "object" ? json : null;
  } catch {
    return null;
  }
}

/** Resolves Android channel release from `RELEASE-MANIFEST.json` (carries forward APK version across desktop-only releases). */
async function fetchFromManifest(url: string, channel: UpdateChannel): Promise<Latest> {
  let res: Response;
  try {
    res = await fetchWithin(url, 10_000, { headers: { "Cache-Control": "no-cache" } });
    if (res.status === 404 || res.status === 410) {
      const alt = alternateReleaseUrl(url);
      if (alt) res = await fetchWithin(alt, 10_000, { headers: { "Cache-Control": "no-cache" } });
    }
  } catch {
    return { kind: "unknown", why: "offline" };
  }
  if (!res.ok) {
    return { kind: "unknown", why: res.status === 404 ? "missing" : res.status === 403 || res.status === 429 ? "limited" : "offline" };
  }
  const manifest = parseReleaseManifest(await res.text().catch(() => ""));
  if (!manifest) return { kind: "unknown", why: "missing" };
  const release = isIosTestFlightPlatform()
    ? manifestToIosRelease(manifest, channel)
    : manifestToAndroidRelease(manifest, channel);
  if (!release) return { kind: "none" };
  return { kind: "release", release };
}

/** Fallback for older releases without `RELEASE-MANIFEST.json`: parses `SHA256SUMS`. */
async function fetchFromSums(url: string, channel: UpdateChannel): Promise<Latest> {
  let res: Response;
  try {
    res = await fetchWithin(url, 10_000);
    if (res.status === 404 || res.status === 410) {
      const alt = alternateReleaseUrl(url);
      if (alt) res = await fetchWithin(alt, 10_000);
    }
  } catch {
    return { kind: "unknown", why: "offline" };
  }
  if (!res.ok) return { kind: "unknown", why: res.status === 404 ? "missing" : res.status === 403 || res.status === 429 ? "limited" : "offline" };
  const found = releaseFromSums(await res.text().catch(() => ""));
  if (!found) return { kind: "unknown", why: "offline" };
  const matchedEntry =
    pickPreferredChannelAssetFromSums(found.sums, "android-arm64", found.version) ??
    pickPreferredChannelAssetFromSums(found.sums, "android-arm64");
  if (!matchedEntry) return { kind: "unknown", why: "missing" };
  if (!isReleaseEligibleForChannel(matchedEntry.version, channel)) return { kind: "none" };
  return {
    kind: "release",
    release: {
      version: matchedEntry.version,
      url: releaseAssetUrl(matchedEntry.version, matchedEntry.fileName),
      fileName: matchedEntry.fileName,
      size: 0,
      sha256: matchedEntry.sha256,
      page: `https://github.com/${RELEASE_REPO}/releases/tag/v${matchedEntry.version}`,
      notes: "",
      prerelease: isPrereleaseVersion(matchedEntry.version),
      channel,
    },
  };
}

async function raceMirrorCalls(fns: Array<() => Promise<Latest>>): Promise<Latest | null> {
  if (!fns.length) return null;
  try {
    return await Promise.any(
      fns.map(async (fn) => {
        const r = await fn();
        if (r.kind === "unknown") throw new Error(r.why);
        return r;
      }),
    );
  } catch {
    return null;
  }
}

/** Sources in order until one answers; bypasses stale mirror `/latest` whenever Relay or push hint knows a newer version. */
async function fetchLatest(
  relayServer?: string,
  minExpectedVersion?: string,
  channel: UpdateChannel = "stable",
): Promise<Latest> {
  const china = inMainlandChina();
  const relayPromise = fetchRelayLatest(relayServer, channel);
  const apiBetaPromise = channel === "beta" ? fetchFromApi("beta") : Promise.resolve<Latest | null>(null);
  const manifests = releaseSources(LATEST_MANIFEST_URL, china).map((u) => () => fetchFromManifest(u, channel));
  const sums = releaseSources(LATEST_SUMS_URL, china).map((u) => () => fetchFromSums(u, channel));

  let base: Latest | null = null;
  if (china && manifests.length > 1) {
    const mHit = await raceMirrorCalls(manifests.slice(0, -1));
    if (mHit) base = mHit;
    else {
      const sHit = await raceMirrorCalls(sums.slice(0, -1));
      if (sHit) base = sHit;
      else {
        const rest = [() => fetchFromApi(channel), manifests[manifests.length - 1]!, sums[sums.length - 1]!];
        let last: Latest = { kind: "unknown", why: "offline" };
        for (const attempt of rest) {
          last = await attempt();
          if (last.kind !== "unknown") {
            base = last;
            break;
          }
        }
        base ??= last;
      }
    }
  } else {
    const tries = [...manifests, () => fetchFromApi(channel), ...sums];
    let last: Latest = { kind: "unknown", why: "offline" };
    for (const attempt of tries) {
      last = await attempt();
      if (last.kind !== "unknown") {
        base = last;
        break;
      }
    }
    base ??= last;
  }

  const [relay, apiBeta] = await Promise.all([relayPromise, apiBetaPromise]);
  if (
    apiBeta?.kind === "release" &&
    (base.kind !== "release" || compareVersions(apiBeta.release.version, base.release.version) > 0)
  ) {
    base = apiBeta;
  }

  const baseVer = base.kind === "release" ? base.release.version : "";
  const candidates = [minExpectedVersion, relay?.latest]
    .map((v) => parseVersion(v)?.raw ?? "")
    .filter((v) => Boolean(v) && isReleaseEligibleForChannel(v, channel));
  let newestHint = "";
  for (const c of candidates) {
    if (!newestHint || compareVersions(c, newestHint) > 0) newestHint = c;
  }

  if (newestHint && (!baseVer || compareVersions(newestHint, baseVer) > 0)) {
    const relayManifest = relay?.manifest ? parseReleaseManifest(JSON.stringify(relay.manifest)) : null;
    if (
      relayManifest &&
      isReleaseEligibleForChannel(relayManifest.releaseVersion, channel) &&
      compareVersions(relayManifest.releaseVersion, newestHint) >= 0
    ) {
      const notes = typeof relay?.notes === "string" ? shortReleaseNotes(relay.notes) : "";
      const r = isIosTestFlightPlatform()
        ? manifestToIosRelease(relayManifest, channel, notes)
        : manifestToAndroidRelease(relayManifest, channel, notes);
      if (r && (!baseVer || compareVersions(r.version, baseVer) > 0)) {
        return { kind: "release", release: r };
      }
    }
    const taggedUrl = releaseAssetUrl(newestHint, "RELEASE-MANIFEST.json");
    const taggedHit = await raceMirrorCalls(
      releaseSources(taggedUrl, china).map((u) => () => fetchFromManifest(u, channel)),
    );
    if (taggedHit?.kind === "release" && (!baseVer || compareVersions(taggedHit.release.version, baseVer) > 0)) {
      return taggedHit;
    }
  }

  return base;
}

/** The GitHub API: scans recent non-draft releases to find the newest eligible release that ships an Android APK. */
async function fetchFromApi(channel: UpdateChannel = "stable"): Promise<Latest> {
  const apiHeaders = { Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" };
  let res: Response;
  try {
    res = await fetchWithin(RELEASES_LIST_API_URL, 12_000, { headers: apiHeaders });
    if (res.status === 404 || res.status === 410) {
      const alt = alternateReleaseUrl(RELEASES_LIST_API_URL);
      if (alt) res = await fetchWithin(alt, 12_000, { headers: apiHeaders });
    }
  } catch {
    return { kind: "unknown", why: "offline" };
  }
  if (res.status === 404) return { kind: "none" };
  if (!res.ok) return { kind: "unknown", why: res.status === 403 || res.status === 429 ? "limited" : "offline" };
  const list = (await res.json().catch(() => null)) as GithubReleaseListItem[] | null;
  if (!Array.isArray(list)) return { kind: "unknown", why: "offline" };
  const selected = isIosTestFlightPlatform()
    ? selectIosReleaseFromGithubList(list, channel)
    : selectAndroidReleaseFromGithubList(list, channel);
  if (!selected) return { kind: "none" };
  return { kind: "release", release: selected };
}

export function notifyReleaseAvailable(version?: string): void {
  if (!canCheckUpdates()) return;
  const s = useSettings.getState();
  if (!s.updateAutoPrompt) return;
  if (isMockServer(s.server)) return;
  const channel = activeMobileUpdateChannel(s.updateChannel, currentVersion());
  if (
    !shouldAcceptMobilePushNotification({
      version,
      currentVersion: currentVersion(),
      knownReleaseVersion: s.updateRelease?.version,
      channel,
    })
  ) {
    return;
  }
  const clean = parseVersion(version)?.raw;
  if (!clean) return;
  void checkForUpdate(false, clean, channel);
}

/**
 * `manual`: the person tapped "检查更新" and wants an answer. Otherwise this is the quiet
 * background check, which runs at most every 30 minutes unless pushed a newer release.
 */
export async function checkForUpdate(
  manual = false,
  minExpectedVersion?: string,
  channelOverride?: UpdateChannel,
): Promise<void> {
  const s = useSettings.getState();
  const { phase } = useUpdate.getState();
  if (phase === "checking" || phase === "downloading") return;
  if (!canCheckUpdates()) {
    if (manual) set({ phase: "latest", note: "当前平台不支持应用内检查更新" });
    return;
  }
  if (isMockServer(s.server)) {
    if (manual) set({ phase: "latest", note: "演示模式不检查更新" });
    return;
  }
  const channel: UpdateChannel =
    manual && channelOverride
      ? normalizeUpdateChannel(channelOverride)
      : activeMobileUpdateChannel(s.updateChannel, currentVersion());
  const hasNewerPush =
    Boolean(minExpectedVersion) &&
    isReleaseEligibleForChannel(minExpectedVersion, channel) &&
    (!s.updateRelease || compareVersions(minExpectedVersion!, s.updateRelease.version) > 0);
  if (!manual && !hasNewerPush && Date.now() - s.updateCheckedAt < CHECK_EVERY_MS) {
    syncPhase();
    return;
  }
  if (manual) set({ phase: "checking", note: null });
  const latest = await fetchLatest(s.server ?? undefined, minExpectedVersion, channel);
  if (latest.kind === "unknown") {
    applog("info", "update", `update check (${channel}) failed: ${latest.why}`);
    // Try again on the next start rather than waiting 30 minutes.
    syncPhase(manual ? (latest.why === "limited" ? "GitHub 暂时不让查了，过一会儿再试" : "暂时连不上 GitHub，过会儿再试") : null);
    return;
  }
  const release = latest.kind === "release" ? latest.release : null;
  const eligible = release ? isReleaseEligibleForChannel(release.version, channel, release.prerelease) : false;
  const newer = Boolean(release?.url) && eligible && compareVersions(release!.version, currentVersion()) > 0;
  useSettings.getState().set({
    updateCheckedAt: Date.now(),
    updateRelease: newer ? release : null,
    // Found by hand in Settings: the person is already looking at it, so no extra prompt.
    ...(manual && newer && release?.url ? { updatePrompted: release.version } : {}),
  });
  syncPhase(null);
}

/** Phase from what is known, superseding any earlier staged APK when a newer release lands. */
function syncPhase(note: string | null = null): void {
  const { phase, downloadedVersion } = useUpdate.getState();
  const r = useSettings.getState().updateRelease;
  const newer = !!r?.url && compareVersions(r.version, currentVersion()) > 0;
  if (phase === "downloading" || phase === "permission") return;
  if (phase === "ready") {
    if (newer && r && r.version !== downloadedVersion) {
      set({ phase: "available", path: null, downloadedVersion: null, progress: 0, note });
    }
    return;
  }
  set({ phase: newer ? "available" : note || phase !== "idle" ? "latest" : "idle", note });
}

/** Downloads the newer APK, then opens the installer. Without the native updater, opens the release page. */
export async function downloadUpdate(): Promise<void> {
  const curSettings = useSettings.getState();
  const curRel = curSettings.updateRelease;
  if (isIosTestFlightPlatform()) {
    const opened = await openIosTestFlightApp({ fallbackReleasePage: curRel?.page });
    if (!opened.opened) {
      set({ note: "未能打开 TestFlight，请手动打开 TestFlight App 更新" });
    }
    return;
  }
  if (!curRel || !updatesSupported) return;
  if (Date.now() - curSettings.updateCheckedAt > 5_000) {
    const dlChannel = curRel.channel ?? (isPrereleaseVersion(curRel.version) ? "beta" : currentUpdateChannel());
    await Promise.race([
      checkForUpdate(false, curRel.version, dlChannel),
      new Promise<void>((res) => setTimeout(res, 3000)),
    ]);
  }
  const r = useSettings.getState().updateRelease;
  if (!r || !updatesSupported) return;
  const native = PocketNative;
  if (!r.url || !native?.downloadUpdate || !native.installUpdate) {
    await Linking.openURL(r.page).catch(() => undefined);
    return;
  }
  if (useUpdate.getState().phase === "downloading") return;
  set({ phase: "downloading", progress: 0, downloadedVersion: null, conflict: null, note: null });
  const sub = native.addListener("onUpdateProgress", (e) => {
    if (e.total > 0) set({ progress: Math.min(1, e.received / e.total) });
  });
  try {
    let path: string | null = null;
    let failed: unknown;
    const china = inMainlandChina();
    const fallbackNames = Array.from(
      new Set([
        ...((r as { fallbackFileName?: string }).fallbackFileName ? [(r as { fallbackFileName?: string }).fallbackFileName!] : []),
        ...releaseAssetBrandAliases(r.fileName),
      ]),
    );
    const baseAssetUrls = [r.url, ...fallbackNames.map((name) => releaseAssetUrl(r.version, name))];
    const urls = Array.from(
      new Set(
        baseAssetUrls.flatMap((u) => {
          const alt = alternateReleaseUrl(u);
          return [...allReleaseSources(u, china), ...(alt ? allReleaseSources(alt, china) : [])];
        }),
      ),
    );
    if (native.downloadUpdateUrls) {
      path = await native.downloadUpdateUrls(urls, r.fileName, r.size, r.sha256 ?? "");
    } else {
      for (const url of urls) {
        try {
          path = await native.downloadUpdate!(url, r.fileName, r.size, r.sha256 ?? "");
          break;
        } catch (e) {
          failed = e;
          applog("info", "update", `download of ${r.version} from ${url.replace(/^https?:\/\/([^/]+).*$/, "$1")} failed: ${(e as Error)?.message ?? String(e)}`);
          set({ progress: 0 });
        }
      }
    }
    if (!path) throw failed ?? new Error("download failed");
    set({ phase: "ready", path, downloadedVersion: r.version, progress: 1 });
    installUpdate();
  } catch (e) {
    applog("warn", "update", `download of ${r.version} failed: ${(e as Error)?.message ?? String(e)}`);
    // The release may have changed since it was looked up: look again next time.
    useSettings.getState().set({ updateCheckedAt: 0 });
    set({ phase: "available", progress: 0, note: "下载没成功，检查一下网络再试" });
  } finally {
    sub.remove();
  }
}

/** Opens the system installer safely; pre-install conflict checks prevent cryptic OEM crashes or overwrites. */
export function installUpdate(): void {
  const { path } = useUpdate.getState();
  if (!path || !PocketNative?.installUpdate) return;
  let r: string;
  try {
    r = PocketNative.installUpdate(path);
  } catch (e) {
    applog("warn", "update", `installUpdate threw: ${(e as Error)?.message ?? String(e)}`);
    set({
      phase: "conflict",
      conflict: "installer_error",
      note: "调用系统安装器失败，可点这里前往发布页手动下载安装",
    });
    return;
  }
  if (r === "permission") {
    set({ phase: "permission", conflict: null, note: null });
  } else if (r === "missing") {
    set({ phase: "available", path: null, downloadedVersion: null, conflict: null, note: null });
  } else if (r === "signature_mismatch") {
    applog("warn", "update", "APK install blocked before handoff: signature_mismatch");
    set({
      phase: "conflict",
      conflict: "signature_mismatch",
      note: "新包签名与当前安装版本不一致（例如测试签名与正式版切换），直接覆盖会冲突。云端数据不会丢失，请先卸载旧版再从发布页安装",
    });
  } else if (r === "downgrade") {
    applog("warn", "update", "APK install blocked before handoff: downgrade");
    set({
      phase: "conflict",
      conflict: "downgrade",
      note: "安装包版本号低于当前已安装版本，无法直接覆盖。如需降级请先卸载当前版本",
    });
  } else if (r === "invalid_apk") {
    applog("warn", "update", "APK install blocked before handoff: invalid_apk");
    set({
      phase: "available",
      path: null,
      downloadedVersion: null,
      conflict: "invalid_apk",
      note: "下载的安装包校验不完整，请点这里重新下载",
    });
  } else if (r.startsWith("error:")) {
    applog("warn", "update", `installer handoff failed: ${r}`);
    set({
      phase: "conflict",
      conflict: "installer_error",
      note: "系统未打开安装器，可检查系统安装权限或点这里从发布页手动下载",
    });
  } else {
    set({ phase: "ready", conflict: null, note: "按系统提示完成安装" });
  }
}

/** Opens the release download page in browser for manual clean-reinstall conflict recovery. */
export function openReleaseDownloadPage(): void {
  const page = useSettings.getState().updateRelease?.page || `https://github.com/${RELEASE_REPO}/releases`;
  void Linking.openURL(page).catch(() => undefined);
}

/** Back from the "install unknown apps" settings page: carry on if it was allowed. */
export function resumeInstallIfAllowed(): void {
  try {
    if (useUpdate.getState().phase === "permission" && PocketNative?.canInstallUpdates?.()) installUpdate();
  } catch (e) {
    applog("warn", "update", `resumeInstallIfAllowed failed: ${(e as Error)?.message ?? String(e)}`);
  }
}
