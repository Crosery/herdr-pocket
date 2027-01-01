import {
  RELEASE_REPO, alternateReleaseUrl,
  compareVersions,
  decideRegion,
  effectiveUpdateChannel,
  isPrereleaseVersion,
  isReleaseEligibleForChannel,
  normalizeUpdateChannel,
  parseVersion,
  sourceLabel,
  sourcePrefixes,
  type RegionDecision,
  type SourceProbe,
  type UpdateChannel,
} from "@herdr-pocket/protocol";
import {
  appVersion,
  cancelUpdateDownload,
  checkReleaseUpdate,
  downloadAndStageUpdate,
  fetchVersionReleaseNotes,
  fetchVersionSums,
  isH5Web,
  isTauri,
  onUpdateProgress,
  openExternalUrl,
  platformAssetNameHint,
  probeUpdateSources,
  readCachedSourceProbes,
  restartAndApplyUpdate,
  type ReleaseUpdateInfo,
} from "./bridge";
import { clientConfigStore } from "./config";
import { checkAndApplyH5Update } from "./pwa";
import { createStore, settingsStore } from "./store";
import { isMockServer } from "./demoIdentity";
import { logger } from "./log";
import { flushWorkspaceStateNow } from "./workspacePersist";

export type UpdateInstallPhase =
  | "idle"
  | "downloading"
  | "verifying"
  | "staging"
  | "ready"
  | "restarting"
  | "error";

export interface UpdateInstallProgress {
  downloadedBytes: number;
  totalBytes: number | null;
  percent: number | null;
  source?: string;
  message?: string;
}

export interface UpdateState {
  checking: boolean;
  probing: boolean;
  probes: SourceProbe[];
  info: ReleaseUpdateInfo | null;
  error: string | null;
  checkedAt: number | null;
  installPhase: UpdateInstallPhase;
  progress: UpdateInstallProgress | null;
  installError: string | null;
  dismissedVersion: string | null;
  minimized: boolean;
  supersededFrom: string | null;
  manualNotice: string | null;
}

const LAST_KEY = "herdr-pocket-update-checked-at";
export const UPDATE_DISMISSED_STORAGE_KEY = "herdr-pocket-update-dismissed-version";

export function readPersistedDismissedUpdateVersion(): string | null {
  try {
    if (typeof localStorage === "undefined") return null;
    const raw = localStorage.getItem(UPDATE_DISMISSED_STORAGE_KEY)?.trim();
    return raw ? raw : null;
  } catch {
    return null;
  }
}

function savePersistedDismissedUpdateVersion(version: string | null): void {
  try {
    if (typeof localStorage === "undefined") return;
    if (!version) localStorage.removeItem(UPDATE_DISMISSED_STORAGE_KEY);
    else localStorage.setItem(UPDATE_DISMISSED_STORAGE_KEY, version);
  } catch {
    // ignore
  }
}

function readLastCheckedAt(): number | null {
  try {
    return typeof localStorage !== "undefined" ? Number(localStorage.getItem(LAST_KEY)) || null : null;
  } catch {
    return null;
  }
}

function readSyncLocalProbes(): SourceProbe[] {
  try {
    if (typeof localStorage === "undefined") return [];
    const parsed = JSON.parse(localStorage.getItem("herdr-pocket-sources") || "null") as { probes?: unknown } | null;
    if (!parsed || !Array.isArray(parsed.probes)) return [];
    return parsed.probes.filter(
      (p): p is SourceProbe =>
        Boolean(p && typeof p === "object" && typeof (p as SourceProbe).source === "string" && typeof (p as SourceProbe).ok === "boolean" && typeof (p as SourceProbe).ms === "number"),
    );
  } catch {
    return [];
  }
}

function saveLastCheckedAt(at: number): void {
  try {
    if (typeof localStorage !== "undefined") localStorage.setItem(LAST_KEY, String(at));
  } catch {
    // ignore
  }
}

export const updateStore = createStore<UpdateState>({
  checking: false,
  probing: false,
  probes: readSyncLocalProbes(),
  info: null,
  error: null,
  checkedAt: readLastCheckedAt(),
  installPhase: "idle",
  progress: null,
  installError: null,
  dismissedVersion: readPersistedDismissedUpdateVersion(),
  minimized: false,
  supersededFrom: null,
  manualNotice: null,
});

function hydrateCachedProbes(): void {
  if (typeof window === "undefined") return;
  void readCachedSourceProbes().then((cached) => {
    if (!cached?.probes.length) return;
    updateStore.set((prev) => (prev.probes.length === 0 ? { ...prev, probes: cached.probes } : prev));
  });
}

hydrateCachedProbes();

let progressListenerInstalled = false;
function ensureProgressListener(): void {
  if (progressListenerInstalled || !isTauri()) return;
  progressListenerInstalled = true;
  onUpdateProgress((ev) => {
    const cur = updateStore.get();
    if (cur.info && ev.version && ev.version !== cur.info.latest) return;
    if (ev.phase === "error") {
      updateStore.set({
        installPhase: "error",
        installError: ev.message || "更新下载失败",
      });
      return;
    }
    updateStore.set({
      installPhase: ev.phase,
      installError: null,
      progress: {
        downloadedBytes: ev.downloadedBytes,
        totalBytes: ev.totalBytes ?? cur.progress?.totalBytes ?? null,
        percent: ev.percent ?? cur.progress?.percent ?? null,
        source: ev.source ?? cur.progress?.source,
        message: ev.message,
      },
    });
  });
}

/** Where downloads go first, from config.json `update.region` (auto = by time zone). */
export function currentRegion(): RegionDecision {
  return decideRegion({ setting: clientConfigStore.get().config.update.region });
}

/** Sources in the order they are raced for `region`, as host names ("github.com", mirror hosts). */
export function sourceOrder(region: RegionDecision["region"]): string[] {
  return sourcePrefixes(region, clientConfigStore.get().config.update.mirrors).map(sourceLabel);
}

/** Why this region was picked, in a sentence. */
export function regionReason(d: RegionDecision): string {
  switch (d.reason) {
    case "env":
      return "由环境变量 ATMAMIS_MIRROR / HERDR_POCKET_MIRROR 决定";
    case "config":
      return "按你在这里的选择";
    case "time-zone":
      return `按这台电脑的时区 ${d.timeZone || "（未知）"} 判断`;
    case "locale-offset":
      return `按时区偏移和系统语言判断（时区 ${d.timeZone || "未知"}）`;
    default:
      return `时区 ${d.timeZone || "（未知）"} 不在镜像优先的范围里`;
  }
}

/** "先试 a，再试 b、c": the race order, shortened. */
export function orderSentence(region: RegionDecision["region"]): string {
  const [first, ...rest] = sourceOrder(region);
  if (!first) return "";
  return rest.length ? `先试 ${first}，再试 ${rest.slice(0, 3).join("、")}${rest.length > 3 ? " 等" : ""}` : `只用 ${first}`;
}

/** How the last check went: the source that answered and how long it took. */
export function lastSourceSentence(info: ReleaseUpdateInfo): string {
  const won = info.probes?.find((p) => p.ok && (p.source === info.source || sourceLabel(p.source) === info.source));
  if (won) return `上次检查走的是 ${info.source}，${(won.ms / 1000).toFixed(1)} 秒响应`;
  if (!info.probes?.length) return `上次检查直接用了之前测出最快的 ${info.source}`;
  return `上次检查走的是 ${info.source}`;
}

let manualNoticeTimer: ReturnType<typeof setTimeout> | null = null;
function showManualNotice(msg: string, durationMs = 4500): void {
  if (manualNoticeTimer) clearTimeout(manualNoticeTimer);
  updateStore.set({ manualNotice: msg });
  manualNoticeTimer = setTimeout(() => {
    manualNoticeTimer = null;
    updateStore.set({ manualNotice: null });
  }, durationMs);
}

function mergeProbes(existing: SourceProbe[], incoming?: SourceProbe[]): SourceProbe[] {
  if (!incoming?.length) return existing;
  const prevBySource = new Map(existing.map((p) => [p.source, p]));
  const next = new Map<string, SourceProbe>();
  for (const p of existing) next.set(p.source, p);
  for (const p of incoming) {
    // Do not overwrite an actual latency measurement with a race-slack abort error.
    if (!p.ok && p.error === "slower than the winner" && prevBySource.has(p.source)) {
      continue;
    }
    next.set(p.source, p);
  }
  return [...next.values()];
}

export async function probeMirrorsNow(showToast = false): Promise<SourceProbe[]> {
  if (updateStore.get().probing) return updateStore.get().probes;
  updateStore.set({ probing: true });
  try {
    const { region, mirrors, preferredSource } = clientConfigStore.get().config.update;
    const res = await probeUpdateSources({
      setting: region,
      mirrors: [...mirrors],
      preferredSource,
    });
    updateStore.set({ probing: false, probes: res.probes });
    const summary = res.probes
      .map((p) => `${sourceLabel(p.source) || p.source} ${p.ok ? `${p.ms} ms` : "failed"}`)
      .join(", ");
    logger.info(
      "update",
      `mirror probe: region ${res.region}, winner ${res.winner !== undefined ? sourceLabel(res.winner) : "none"}; ${summary}`,
    );
    if (showToast) {
      if (res.winner !== undefined) {
        const hit = res.probes.find((p) => p.source === res.winner && p.ok);
        showManualNotice(`测速完成：最快 ${sourceLabel(res.winner)}${hit ? `（${hit.ms} ms）` : ""}`);
      } else {
        showManualNotice("测速完成：当前没有可用线路，请检查网络", 5000);
      }
    }
    return res.probes;
  } catch (e) {
    updateStore.set({ probing: false });
    const msg = (e as Error).message || "测速失败";
    logger.warn("update", `mirror probe failed: ${msg}`);
    if (showToast) showManualNotice(`测速失败：${msg}`, 5000);
    return updateStore.get().probes;
  }
}

/** Configured update channel in config.json (`"stable"` default, `"beta"` opt-in). */
export function configuredUpdateChannel(): UpdateChannel {
  return normalizeUpdateChannel(clientConfigStore.get().config.update.channel);
}

/**
 * Active update channel for automatic checks and popup gating:
 * `"beta"` when explicitly opted in OR currently running a pre-release build (`vX.Y.Z-beta.N`),
 * otherwise `"stable"`.
 */
export function activeUpdateChannel(currentVer = appVersion()): UpdateChannel {
  return effectiveUpdateChannel(clientConfigStore.get().config.update.channel, currentVer);
}

/** Whether an install flow is actively running or ready to restart. */
function isActiveInstallPhase(phase: UpdateInstallPhase): boolean {
  return (
    phase === "downloading" ||
    phase === "verifying" ||
    phase === "staging" ||
    phase === "ready" ||
    phase === "restarting"
  );
}

/**
 * Whether an update badge/pill (status bar, sidebar, settings dot) should be visible.
 * Stable-channel users NEVER see automatic badges for Beta pre-releases.
 */
export function isDesktopUpdateBadgeVisible(
  st: Pick<UpdateState, "info" | "installPhase">,
  channel: UpdateChannel = activeUpdateChannel(),
): boolean {
  if (!st.info?.hasUpdate) return false;
  if (isActiveInstallPhase(st.installPhase)) return true;
  return isReleaseEligibleForChannel(st.info.latest, channel, st.info.prerelease);
}

/**
 * Whether the floating desktop UpdatePrompt toast card should render.
 * Stable-channel users NEVER receive automatic popups/banners for Beta pre-releases.
 */
export function shouldShowDesktopUpdatePrompt(
  st: Pick<UpdateState, "info" | "minimized" | "dismissedVersion" | "installPhase">,
  channel: UpdateChannel = activeUpdateChannel(),
): boolean {
  if (!st.info?.hasUpdate) return false;
  if (st.minimized) return false;
  if (st.dismissedVersion === st.info.latest && (st.installPhase === "idle" || st.installPhase === "ready")) {
    return false;
  }
  if (isActiveInstallPhase(st.installPhase)) return true;
  return isReleaseEligibleForChannel(st.info.latest, channel, st.info.prerelease);
}

type CheckReason = "manual" | "auto" | "startup" | "push";
const CHECK_PRIORITY: Record<CheckReason, number> = { auto: 0, startup: 1, push: 2, manual: 3 };
let queuedCheck: { reason: CheckReason; minExpectedVersion?: string; channelOverride?: UpdateChannel } | null = null;

function pickHigherVer(a?: string, b?: string): string | undefined {
  if (!a) return b;
  if (!b) return a;
  return compareVersions(a, b) >= 0 ? a : b;
}

export async function checkForUpdate(
  reason: CheckReason,
  minExpectedVersion?: string,
  channelOverride?: UpdateChannel,
): Promise<ReleaseUpdateInfo | null> {
  if ((isH5Web() && reason !== "manual") || (typeof __POCKET_TRIAL_ISOLATED__ !== "undefined" && __POCKET_TRIAL_ISOLATED__)) return null;
  ensureProgressListener();
  const effectiveCh: UpdateChannel =
    reason === "manual" && channelOverride ? normalizeUpdateChannel(channelOverride) : activeUpdateChannel();
  if (updateStore.get().checking) {
    const stronger =
      queuedCheck && CHECK_PRIORITY[queuedCheck.reason] > CHECK_PRIORITY[reason] ? queuedCheck.reason : reason;
    queuedCheck = {
      reason: stronger,
      minExpectedVersion: pickHigherVer(queuedCheck?.minExpectedVersion, minExpectedVersion),
      channelOverride:
        channelOverride === "beta" || queuedCheck?.channelOverride === "beta" ? "beta" : channelOverride ?? queuedCheck?.channelOverride,
    };
    return updateStore.get().info;
  }
  if (reason === "manual") savePersistedDismissedUpdateVersion(null);
  updateStore.set({
    checking: true,
    error: null,
    ...(reason === "manual" ? { dismissedVersion: null, minimized: false, manualNotice: null } : {}),
  });
  const { region, mirrors, preferredSource } = clientConfigStore.get().config.update;
  try {
    // Manual and server-push checks always race fresh sources and check explicit tags when needed.
    const info = await checkReleaseUpdate({
      setting: region,
      mirrors: [...mirrors],
      preferredSource,
      channel: effectiveCh,
      forceRace: reason === "manual" || reason === "push",
      relayServer: settingsStore.get().server ?? undefined,
      minExpectedVersion,
    });
    const at = Date.now();
    saveLastCheckedAt(at);
    const prev = updateStore.get();
    const prevHasUpdate = Boolean(prev.info?.hasUpdate);
    const prevLatest = prev.info?.latest;
    const upgradedVersion =
      prevHasUpdate &&
      info.hasUpdate &&
      Boolean(prevLatest) &&
      compareVersions(info.latest, prevLatest!) > 0;
    const wasDownloading = upgradedVersion && prev.installPhase === "downloading";
    if (wasDownloading) {
      await cancelUpdateDownload();
    }
    const sameLatestReady = !upgradedVersion && prevLatest === info.latest && prev.installPhase === "ready";
    const changedVersion = prevLatest !== info.latest;
    if (upgradedVersion) savePersistedDismissedUpdateVersion(null);
    updateStore.set({
      checking: false,
      info,
      probes: mergeProbes(prev.probes, info.probes),
      checkedAt: at,
      ...(upgradedVersion
        ? {
            supersededFrom: prevLatest!,
            dismissedVersion: null,
            minimized: false,
            installPhase: "idle",
            progress: null,
            installError: null,
          }
        : !prevHasUpdate && info.hasUpdate
          ? {
              supersededFrom: null,
              minimized: false,
              installPhase: "idle",
              progress: null,
              installError: null,
            }
          : changedVersion
            ? { minimized: false, installPhase: "idle", progress: null, installError: null }
            : sameLatestReady
              ? {}
              : {}),
    });
    if (info.hasUpdate && !info.notes?.body) {
      void fetchReleaseNotes(4000, info.latest).then((notes) => {
        if (!notes) return;
        updateStore.set((cur) => (cur.info && cur.info.latest === info.latest ? { ...cur, info: { ...cur.info, notes } } : cur));
      });
    }
    if (wasDownloading) {
      void startUpdateDownload();
    } else if (
      info.hasUpdate &&
      isTauri() &&
      isReleaseEligibleForChannel(info.latest, effectiveCh, info.prerelease) &&
      clientConfigStore.get().config.update.autoCheck &&
      clientConfigStore.get().config.update.autoInstall &&
      updateStore.get().installPhase === "idle"
    ) {
      // Auto-install enabled: silently download & verify the eligible update in background.
      void startUpdateDownload();
    }
    if (reason === "manual" && !info.hasUpdate) {
      showManualNotice(formatUpToDateNotice(info));
    }
    const probes = info.probes?.map((p) => `${sourceLabel(p.source) || p.source} ${p.ok ? `${p.ms} ms` : "failed"}`).join(", ");
    logger.info("update", `${reason} check (${effectiveCh}): current ${info.current}, latest ${info.latest}${info.hasUpdate ? " (update available)" : ""}; region ${info.region} (${info.regionReason}), source ${info.source}${probes ? `; probes ${probes}` : ""}`);
    return info;
  } catch (e) {
    const msg = (e as Error).message || "检查更新失败";
    updateStore.set({ checking: false, error: `${msg}：检查网络，或把“下载线路”换一个再试` });
    if (reason === "manual") {
      showManualNotice(`检查更新失败：${msg}`, 5500);
    }
    logger.warn("update", `${reason} check failed: ${msg}`);
    return null;
  } finally {
    const next = queuedCheck;
    queuedCheck = null;
    if (next) {
      void checkForUpdate(next.reason, next.minExpectedVersion, next.channelOverride);
    }
  }
}

export function notifyReleaseAvailable(version: string | undefined): void {
  if (isH5Web()) {
    void checkAndApplyH5Update({ force: true });
    return;
  }
  const parsed = parseVersion(version);
  if (!parsed) return;
  const clean = parsed.raw;
  if (!isReleaseEligibleForChannel(clean, activeUpdateChannel())) return;
  if (compareVersions(clean, appVersion()) <= 0) return;
  const cur = updateStore.get();
  if (cur.info?.hasUpdate && compareVersions(clean, cur.info.latest) <= 0) return;
  void checkForUpdate("push", clean);
}

/** Native updater answer when a download is already running (`updater.rs`). Not a failure. */
export const UPDATE_ALREADY_DOWNLOADING_RE = /已有更新正在下载中/;

let downloadInFlight: Promise<void> | null = null;

/**
 * Starts (or joins) the update download. Concurrent callers (auto check, re-check after a newer release,
 * the user's button) share one run: v0.2.66 logged `download/stage failed: 已有更新正在下载中` 13 times
 * because overlapping calls all passed the phase guard during the freshness probe.
 */
export function startUpdateDownload(): Promise<void> {
  if (downloadInFlight) return downloadInFlight;
  const run = runUpdateDownload().finally(() => {
    if (downloadInFlight === run) downloadInFlight = null;
  });
  downloadInFlight = run;
  return run;
}

async function runUpdateDownload(): Promise<void> {
  ensureProgressListener();
  const st = updateStore.get();
  let info = st.info;
  if (!info?.hasUpdate) return;
  if (
    st.installPhase === "downloading" ||
    st.installPhase === "verifying" ||
    st.installPhase === "staging" ||
    st.installPhase === "restarting"
  ) {
    return;
  }

  // Pre-download freshness guard: if a newer version landed since the prompt opened, swap directly before downloading.
  if (Date.now() - (st.checkedAt ?? 0) > 5_000) {
    const { region, mirrors, preferredSource } = clientConfigStore.get().config.update;
    const downloadChannel = info.channel ?? (isPrereleaseVersion(info.latest) ? "beta" : activeUpdateChannel());
    try {
      const fresh = await Promise.race<ReleaseUpdateInfo | null>([
        checkReleaseUpdate({
          setting: region,
          mirrors: [...mirrors],
          preferredSource,
          channel: downloadChannel,
          forceRace: true,
          relayServer: settingsStore.get().server ?? undefined,
        }).catch(() => null),
        new Promise<null>((r) => setTimeout(() => r(null), 3_000)),
      ]);
      if (fresh) {
        const at = Date.now();
        saveLastCheckedAt(at);
        if (fresh.hasUpdate && compareVersions(fresh.latest, info.latest) > 0) {
          const prevLatest = info.latest;
          info = fresh;
          updateStore.set({
            info: fresh,
            checkedAt: at,
            supersededFrom: prevLatest,
            dismissedVersion: null,
            minimized: false,
            installPhase: "idle",
            progress: null,
            installError: null,
          });
          if (!fresh.notes?.body) {
            void fetchReleaseNotes(4000, fresh.latest).then((notes) => {
              if (!notes) return;
              updateStore.set((cur) => (cur.info && cur.info.latest === fresh.latest ? { ...cur, info: { ...cur.info, notes } } : cur));
            });
          }
        }
      }
    } catch {
      // keep existing info if quick freshness probe fails
    }
  }

  if (!isTauri()) {
    await openExternalUrl(info.downloadUrl);
    return;
  }

  updateStore.set({
    installPhase: "downloading",
    installError: null,
    progress: {
      downloadedBytes: 0,
      totalBytes: info.assetSize ?? null,
      percent: 0,
      source: info.source,
      message: "正在准备下载…",
    },
  });

  try {
    let sha256 = info.sha256;
    const assetName = info.assetName || platformAssetNameHint(info.latest);
    if (!sha256) {
      const { region, mirrors, preferredSource } = clientConfigStore.get().config.update;
      const sums = await fetchVersionSums(info.latest, { setting: region, mirrors: [...mirrors], preferredSource });
      sha256 = sums?.[assetName];
      if (sha256) {
        updateStore.set((prev) => (prev.info ? { ...prev, info: { ...prev.info, sha256 } } : prev));
      }
    }
    if (!sha256) {
      throw new Error("未获取到安装包 SHA-256 校验值（可能仍在发布上传中）");
    }

    const relayUrls: string[] = [];
    const srv = settingsStore.get().server?.trim();
    if (srv && !isMockServer(srv)) {
      try {
        const parsed = new URL(srv);
        const isLocalHttp = parsed.protocol === "http:" && (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1");
        if (parsed.protocol === "https:" || isLocalHttp) {
          relayUrls.push(`${srv.replace(/\/+$/, "")}/v1/releases/download/v${info.latest}/${assetName}`);
        }
      } catch {
        // ignore invalid configured server URL
      }
    }
    const baseUrls = info.downloadUrls.length ? info.downloadUrls : [info.downloadUrl];
    const dedupedUrls = [...new Set([...relayUrls, ...baseUrls])];

    const res = await downloadAndStageUpdate({
      version: info.latest,
      assetName,
      urls: dedupedUrls,
      expectedSha256: sha256,
    });
    if (res.ready) {
      updateStore.set({
        installPhase: "ready",
        installError: null,
        progress: {
          downloadedBytes: info.assetSize ?? 0,
          totalBytes: info.assetSize ?? null,
          percent: 100,
          source: info.source,
          message: "更新已准备就绪",
        },
      });
    }
  } catch (e) {
    const msg = (e as Error).message || "下载或校验更新失败";
    if (msg === "SUPERSEDED_BY_NEWER_RELEASE") return;
    if (UPDATE_ALREADY_DOWNLOADING_RE.test(msg)) {
      // The native download started earlier is still running; its progress events keep the UI current.
      logger.debug("update", "download already running natively; attached to its progress");
      updateStore.set((cur) => (cur.installPhase === "error" ? cur : { ...cur, installPhase: "downloading", installError: null }));
      return;
    }
    logger.warn("update", `download/stage failed: ${msg}`);
    updateStore.set({
      installPhase: "error",
      installError: msg,
    });
  }
}

let restartInFlight: Promise<void> | null = null;

export function restartToApplyUpdate(): Promise<void> {
  if (restartInFlight) return restartInFlight;
  const st = updateStore.get();
  if (st.installPhase !== "ready") return Promise.resolve();
  updateStore.set({ installPhase: "restarting", installError: null });
  const run = (async () => {
    try {
      await flushWorkspaceStateNow().catch(() => {});
      await restartAndApplyUpdate();
    } catch (e) {
      const msg = (e as Error).message || "重启并安装更新失败";
      logger.warn("update", `restart/apply failed: ${msg}`);
      updateStore.set({ installPhase: "error", installError: msg });
    }
  })().finally(() => {
    if (restartInFlight === run) restartInFlight = null;
  });
  restartInFlight = run;
  return run;
}

export function minimizeUpdatePrompt(): void {
  updateStore.set({ minimized: true });
}

export function restoreUpdatePrompt(): void {
  savePersistedDismissedUpdateVersion(null);
  updateStore.set({ minimized: false, dismissedVersion: null });
}

export function dismissUpdatePrompt(): void {
  const cur = updateStore.get();
  const latest = cur.info?.latest;
  if (!latest) return;
  savePersistedDismissedUpdateVersion(latest);
  if (cur.installPhase === "error") {
    updateStore.set({ dismissedVersion: latest, minimized: false, installPhase: "idle", installError: null });
    return;
  }
  updateStore.set({ dismissedVersion: latest, minimized: false });
}

export interface ReleaseNotes {
  body: string;
  url: string;
  publishedAt: string;
}

function stripInstallFooter(body: string): string {
  const cut = body.search(/\r?\n---\r?\n+Relay image:/);
  return (cut > 0 ? body.slice(0, cut) : body).trim();
}

/**
 * Prefers the release's mirrored RELEASE-NOTES.md asset (fast in Mainland China without GitHub API),
 * then falls back to GitHub Releases API when needed.
 */
export async function fetchReleaseNotes(timeoutMs = 4000, version?: string): Promise<ReleaseNotes | null> {
  const curInfo = updateStore.get().info;
  const target = (version || curInfo?.latest || "").trim().replace(/^v/i, "");
  if (curInfo?.notes?.body && (!target || curInfo.latest === target)) {
    return curInfo.notes;
  }
  if (target) {
    try {
      const { region, mirrors, preferredSource } = clientConfigStore.get().config.update;
      const mirrorNotes = await fetchVersionReleaseNotes(target, { setting: region, mirrors: [...mirrors], preferredSource });
      if (mirrorNotes) {
        return {
          body: stripInstallFooter(mirrorNotes),
          url: updateStore.get().info?.pageUrl || `https://github.com/${RELEASE_REPO}/releases/tag/v${target}`,
          publishedAt: "",
        };
      }
    } catch {
      // Fallback to GitHub API below
    }
  }
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), timeoutMs);
  try {
    const endpoint =
      target && isPrereleaseVersion(target)
        ? `https://api.github.com/repos/${RELEASE_REPO}/releases/tags/v${encodeURIComponent(target)}`
        : `https://api.github.com/repos/${RELEASE_REPO}/releases/latest`;
    const reqInit = { signal: abort.signal, headers: { Accept: "application/vnd.github+json" } };
    let res = await fetch(endpoint, reqInit);
    const alt = (res.status === 404 || res.status === 410) ? alternateReleaseUrl(endpoint) : null;
    if (alt) res = await fetch(alt, reqInit);
    if (!res.ok) return null;
    const j = (await res.json()) as { body?: string; html_url?: string; published_at?: string };
    const cleanBody = j.body ? stripInstallFooter(j.body) : "";
    return cleanBody ? { body: cleanBody, url: j.html_url ?? "", publishedAt: j.published_at ?? "" } : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

const RETRY_BACKOFF_MS = [30_000, 120_000, 600_000];

function focusRecheckMs(): number {
  return Math.min(
    10 * 60_000,
    Math.max(60_000, clientConfigStore.get().config.update.checkIntervalHours * 3_600_000),
  );
}

/** Startup check (after 4s, immune to unrelated config loads) + focus/wake re-checks + retry backoff. */
export function startAutoUpdateChecks(
  checkFn: (reason: "manual" | "auto" | "startup" | "push", minExpectedVersion?: string) => Promise<ReleaseUpdateInfo | null> = checkForUpdate,
): () => void {
  // Online H5 follows the upstream relay bundle silently via Service Worker / entry-asset checks.
  if (isH5Web()) return () => {};
  ensureProgressListener();
  hydrateCachedProbes();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let startupTimer: ReturnType<typeof setTimeout> | null = null;
  let startupDone = false;
  let failStreak = 0;
  let stopped = false;

  const scheduleNext = (delayMs: number) => {
    if (stopped) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      if (stopped || !clientConfigStore.get().config.update.autoCheck) return;
      void checkFn("auto").then((res) => {
        failStreak = res ? 0 : failStreak + 1;
        plan();
      });
    }, Math.min(Math.max(10_000, delayMs), 2 ** 31 - 1));
  };

  let prevAuto = clientConfigStore.get().config.update.autoCheck;
  let prevEffectiveAutoInstall = Boolean(
    clientConfigStore.get().config.update.autoCheck && clientConfigStore.get().config.update.autoInstall,
  );
  let prevHours = clientConfigStore.get().config.update.checkIntervalHours;
  let prevChannel = clientConfigStore.get().config.update.channel;

  const plan = () => {
    if (stopped) return;
    const { autoCheck, checkIntervalHours } = clientConfigStore.get().config.update;
    if (!autoCheck) {
      if (timer) clearTimeout(timer);
      timer = null;
      if (startupTimer) clearTimeout(startupTimer);
      startupTimer = null;
      return;
    }

    if (!startupDone) {
      if (!startupTimer) {
        startupTimer = setTimeout(() => {
          startupTimer = null;
          startupDone = true;
          if (stopped || !clientConfigStore.get().config.update.autoCheck) return;
          void checkFn("startup").then((res) => {
            failStreak = res ? 0 : failStreak + 1;
            plan();
          });
        }, 4_000);
      }
      return;
    }

    if (failStreak > 0) {
      const backoff = RETRY_BACKOFF_MS[Math.min(failStreak - 1, RETRY_BACKOFF_MS.length - 1)]!;
      scheduleNext(backoff);
      return;
    }

    const every = checkIntervalHours * 3_600_000;
    const last = updateStore.get().checkedAt ?? 0;
    const jitter = every * (Math.random() * 0.2 - 0.1);
    const wait = Math.max(15_000, last + every + jitter - Date.now());
    scheduleNext(wait);
  };

  const onFocusOrOnline = () => {
    if (stopped || !clientConfigStore.get().config.update.autoCheck) return;
    const last = updateStore.get().checkedAt ?? 0;
    if (Date.now() - last > focusRecheckMs() && !updateStore.get().checking) {
      void checkFn("auto").then((res) => {
        failStreak = res ? 0 : failStreak + 1;
        plan();
      });
    }
  };

  plan();
  const off = clientConfigStore.subscribe(() => {
    const { autoCheck, autoInstall, checkIntervalHours, channel } = clientConfigStore.get().config.update;
    if (channel !== prevChannel) {
      prevChannel = channel;
      const cur = updateStore.get();
      if (
        activeUpdateChannel() === "stable" &&
        cur.info &&
        isPrereleaseVersion(cur.info.latest) &&
        cur.installPhase === "idle"
      ) {
        updateStore.set({ info: null, dismissedVersion: null, minimized: false, supersededFrom: null });
      }
    }
    const effectiveAutoInstall = Boolean(autoCheck && autoInstall);
    if (effectiveAutoInstall && !prevEffectiveAutoInstall) {
      const cur = updateStore.get();
      if (
        cur.info?.hasUpdate &&
        isTauri() &&
        isReleaseEligibleForChannel(cur.info.latest, activeUpdateChannel(), cur.info.prerelease) &&
        cur.installPhase === "idle"
      ) {
        void startUpdateDownload();
      } else if (!cur.checking) {
        void checkFn("auto");
      }
    }
    prevEffectiveAutoInstall = effectiveAutoInstall;
    if (autoCheck !== prevAuto || checkIntervalHours !== prevHours) {
      prevAuto = autoCheck;
      prevHours = checkIntervalHours;
      plan();
    }
  });
  if (typeof window !== "undefined") {
    window.addEventListener("focus", onFocusOrOnline);
    window.addEventListener("online", onFocusOrOnline);
  }
  return () => {
    stopped = true;
    off();
    if (timer) clearTimeout(timer);
    if (startupTimer) clearTimeout(startupTimer);
    if (typeof window !== "undefined") {
      window.removeEventListener("focus", onFocusOrOnline);
      window.removeEventListener("online", onFocusOrOnline);
    }
  };
}

export interface InstalledVersionBadge {
  isBeta: boolean;
  label: "Beta 测试版" | "正式版";
  tone: "lav" | "mint";
}

/**
 * Classifies the currently installed binary strictly by its own version string.
 * Subscribing to the Beta update channel (`update.channel = "beta"`) must never
 * relabel an installed stable build (e.g. `0.3.36`) as a Beta build.
 */
export function describeInstalledVersionBadge(version: string): InstalledVersionBadge {
  return isPrereleaseVersion(version)
    ? { isBeta: true, label: "Beta 测试版", tone: "lav" }
    : { isBeta: false, label: "正式版", tone: "mint" };
}

/**
 * Formats the up-to-date status line when `!info.hasUpdate`, strictly based on
 * the actual installed/latest version type rather than subscribed channel.
 */
export function formatUpToDateStatus(
  info: Pick<ReleaseUpdateInfo, "current" | "latest" | "prerelease">,
  checkedSuffix = "",
): string {
  const current = info.current;
  const latest = info.latest || current;
  if (current && latest && compareVersions(current, latest) > 0) {
    if (isPrereleaseVersion(current) && !isPrereleaseVersion(latest)) {
      return `当前测试版 v${current} 已高于最新正式版 v${latest}${checkedSuffix}`;
    }
    return `当前版本 v${current} 已是最新${checkedSuffix}`;
  }
  const versionIsBeta = Boolean(info.prerelease || isPrereleaseVersion(latest));
  return `已是最新${versionIsBeta ? "测试" : "正式"}版本 v${latest}${checkedSuffix}`;
}

/** Formats the manual-check floating notice banner when `!info.hasUpdate`. */
export function formatUpToDateNotice(
  info: Pick<ReleaseUpdateInfo, "current" | "latest" | "prerelease">,
): string {
  const current = info.current;
  const latest = info.latest || current;
  if (current && latest && compareVersions(current, latest) > 0) {
    if (isPrereleaseVersion(current) && !isPrereleaseVersion(latest)) {
      return `当前测试版 v${current} 已高于最新正式版 v${latest}`;
    }
    return `当前版本 v${current} 已是最新`;
  }
  const versionIsBeta = Boolean(info.prerelease || isPrereleaseVersion(latest));
  return `当前已是最新${versionIsBeta ? "测试" : "正式"}版 v${current || latest}`;
}

/** Formats the short toast shown after clicking "检查更新" when `!info.hasUpdate`. */
export function formatUpToDateToast(
  info: Pick<ReleaseUpdateInfo, "current" | "latest" | "prerelease">,
): string {
  const current = info.current;
  const latest = info.latest || current;
  if (current && latest && compareVersions(current, latest) > 0) {
    if (isPrereleaseVersion(current) && !isPrereleaseVersion(latest)) {
      return `当前测试版 v${current} 已高于最新正式版`;
    }
    return "当前版本已是最新";
  }
  const versionIsBeta = Boolean(info.prerelease || isPrereleaseVersion(latest));
  return versionIsBeta ? "已是最新测试版" : "已是最新正式版";
}
