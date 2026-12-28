/**
 * Pure presentation, state-machine, single-flight refresh, and window-move consent helpers
 * for Mobile OpenCU (`Daily-AC/opencu`, MIT).
 */
import type { RpcResult } from "@herdr-pocket/protocol";

export const MOBILE_WINDOW_MOVE_CONSENT_UNSUPPORTED_NOTICE =
  "该电脑端版本暂不支持自动记住，升级主机端后即可生效";

export const MOBILE_WINDOW_MOVE_CONSENT_SCOPE_SUBTITLE =
  "开启后电脑操控不再每次弹出移窗确认卡片；作用于本机当前用户的所有应用、会话与助理，可随时关闭撤销";

const MOBILE_CONSENT_RPC_TIMEOUT_MS = 12_000;

export type MobileOpenCuStatusLike = RpcResult<"cu.status"> & {
  refreshing?: boolean;
  windowMoveConsentAlways?: boolean;
  repairAction?: "enable_opencu" | "install_opencu";
  visionOcrReady?: boolean;
  ocrReady?: boolean;
  virtualDesktopReady?: boolean;
};

export const MOBILE_OPENCU_CLI_SNIPPETS = [
  { id: "cu-status", label: "查看本地引擎状态", command: "hrp cu status" },
  { id: "cu-doctor", label: "运行权限与环境诊断", command: "hrp cu doctor" },
  { id: "cu-install", label: "安装或修复本地引擎", command: "hrp cu install" },
] as const;

export interface MobileOpenCuCapabilities {
  engineLabel: string;
  visionOcrReady: boolean;
  visionOcrLabel: "文字识别就绪" | "等待开启";
  virtualDesktopReady: boolean;
  virtualDesktopLabel: "虚拟桌面就绪" | "等待就绪";
  refreshing: boolean;
}

export interface MobileOpenCuPrimaryAction {
  state: "not_ready" | "needs_repair" | "ready";
  ctaKind: "enable_and_ready" | "repair" | "ready";
  ctaLabel: "一键开启并就绪" | "一键修复" | "已就绪";
  updateLabel?: string;
  repairIntent?: "install" | "update" | "setup";
  diagnosisHint?: string;
}

export interface MobileWindowMoveConsentViewState {
  state: "enabled" | "disabled" | "unknown";
  checked: boolean;
  statusLabel: string;
}

export interface MobileSetWindowMoveConsentResult {
  ok: boolean;
  windowMoveConsentAlways?: boolean;
  supported: boolean;
  notice: string;
}

export interface MobileCuStatusRefreshCoalescer<T> {
  runForceRefresh: (hostId: string, fetcher: () => Promise<T | null>) => Promise<T | null>;
  hasInFlight: (hostId: string) => boolean;
}

/** Single-flight coalescer for `{ forceRefresh: true }` follow-up `cu.status` RPCs per host. */
export function createMobileCuStatusRefreshCoalescer<T>(): MobileCuStatusRefreshCoalescer<T> {
  const inflight = new Map<string, Promise<T | null>>();
  return {
    runForceRefresh(hostId, fetcher) {
      const existing = inflight.get(hostId);
      if (existing) return existing;
      const run = (async () => {
        try { return await fetcher(); } catch { return null; }
      })().finally(() => { if (inflight.get(hostId) === run) inflight.delete(hostId); });
      inflight.set(hostId, run);
      return run;
    },
    hasInFlight: (hostId) => inflight.has(hostId),
  };
}

export function detectMobileLiveOpenCuVersion(
  cuStatus: Partial<Pick<RpcResult<"cu.status">, "version" | "upstream">> | null | undefined,
): string | null {
  const live = cuStatus?.version?.trim() || cuStatus?.upstream?.version?.trim();
  const cleaned = live ? live.replace(/^v+/i, "").trim() : "";
  return cleaned || null;
}

export function resolveMobileLiveOpenCuVersion(
  cuStatus: Partial<Pick<RpcResult<"cu.status">, "version" | "upstream">> | null | undefined,
  fallbackVersion?: string,
): string {
  return detectMobileLiveOpenCuVersion(cuStatus) || (fallbackVersion || "0.9.2").replace(/^v+/i, "");
}

export function formatMobileOpenCuMetaLine(
  fallbackVersion: string,
  cuStatus: Pick<RpcResult<"cu.status">, "installed" | "version" | "upstream" | "runtimeMode"> | null | undefined,
): string {
  if (!cuStatus?.installed) return `官方 · v${fallbackVersion}`;
  const liveVer = resolveMobileLiveOpenCuVersion(cuStatus, fallbackVersion);
  return cuStatus.runtimeMode === "pure-swift" ? `OpenCU · v${liveVer} · 原生 Swift 引擎` : `OpenCU · v${liveVer}`;
}

export function formatMobileOpenCuEngineLabel(
  cuStatus: Partial<Pick<RpcResult<"cu.status">, "installed" | "version" | "upstream" | "runtimeMode">> | null | undefined,
): string {
  if (!cuStatus?.installed) return "尚未安装引擎";
  const detected = detectMobileLiveOpenCuVersion(cuStatus);
  const kind = cuStatus.runtimeMode === "pure-swift" ? "原生引擎" : "本地引擎";
  return detected ? `v${detected} ${kind}` : `${kind}（版本检测中）`;
}

export function resolveMobileOpenCuCapabilities(
  cuStatus: Partial<MobileOpenCuStatusLike> | null | undefined,
): MobileOpenCuCapabilities {
  const installed = Boolean(cuStatus?.installed);
  const enabled = Boolean(cuStatus?.enabled);
  const desktopReady = installed && cuStatus?.desktopReady !== false;
  const explicitOcr =
    typeof cuStatus?.visionOcrReady === "boolean"
      ? cuStatus.visionOcrReady
      : typeof cuStatus?.ocrReady === "boolean"
        ? cuStatus.ocrReady
        : null;
  const visionOcrReady = explicitOcr !== null ? explicitOcr : Boolean(installed && enabled && desktopReady);
  const explicitVd = typeof cuStatus?.virtualDesktopReady === "boolean" ? cuStatus.virtualDesktopReady : null;
  const virtualDesktopReady =
    explicitVd !== null ? explicitVd : Boolean(installed && enabled && cuStatus?.agentDesktopSupported && desktopReady);

  return {
    engineLabel: formatMobileOpenCuEngineLabel(cuStatus),
    visionOcrReady,
    visionOcrLabel: visionOcrReady ? "文字识别就绪" : "等待开启",
    virtualDesktopReady,
    virtualDesktopLabel: virtualDesktopReady ? "虚拟桌面就绪" : "等待就绪",
    refreshing: cuStatus?.refreshing === true,
  };
}

export function resolveMobileOpenCuPrimaryAction(
  cuStatus: Partial<MobileOpenCuStatusLike> | null | undefined,
): MobileOpenCuPrimaryAction {
  if (cuStatus?.repairAction === "enable_opencu") {
    return {
      state: "not_ready", ctaKind: "enable_and_ready", ctaLabel: "一键开启并就绪",
      diagnosisHint: "主机端已安装引擎但尚未开启，点击即可一键启用。",
    };
  }
  if (cuStatus?.repairAction === "install_opencu") {
    return !cuStatus.installed || !cuStatus.enabled
      ? { state: "not_ready", ctaKind: "enable_and_ready", ctaLabel: "一键开启并就绪", repairIntent: "install", diagnosisHint: "主机建议安装本地桌面操控引擎，点一下即可自动部署。" }
      : { state: "needs_repair", ctaKind: "repair", ctaLabel: "一键修复", repairIntent: "install", diagnosisHint: "主机建议重装本地桌面操控引擎，点击一键修复即可恢复。" };
  }
  if (!cuStatus || !cuStatus.installed || !cuStatus.enabled) {
    return {
      state: "not_ready", ctaKind: "enable_and_ready", ctaLabel: "一键开启并就绪",
      diagnosisHint: !cuStatus?.installed ? "尚未安装本地桌面操控引擎，点一下即可在主机端自动开启并部署。" : "桌面操控尚未开启，点击即可一键启用。",
    };
  }
  const latestVer = cuStatus.latestVersion?.trim().replace(/^v+/i, "") ?? "";
  const hasUpdate = Boolean(cuStatus.updateAvailable && latestVer);
  const degraded = cuStatus.desktopReady === false || cuStatus.supported === false;
  if (degraded) {
    return {
      state: "needs_repair", ctaKind: "repair", ctaLabel: "一键修复",
      repairIntent: cuStatus.desktopReady === false ? "install" : "setup",
      ...(hasUpdate ? { updateLabel: `一键更新至 v${latestVer}` } : {}),
      diagnosisHint: cuStatus.note?.trim() || "检测到本地桌面操控状态异常，点击一键修复重新就绪。",
    };
  }
  if (hasUpdate) {
    return {
      state: "needs_repair", ctaKind: "repair", ctaLabel: "一键修复",
      updateLabel: `一键更新至 v${latestVer}`, repairIntent: "update",
      diagnosisHint: `主机端可升级至 v${latestVer}，点击即可自动更新。`,
    };
  }
  return { state: "ready", ctaKind: "ready", ctaLabel: "已就绪" };
}

/** `undefined` means unknown or hostd not yet upgraded — never treated as rejected. */
export function resolveMobileWindowMoveConsentState(
  cuStatus: Partial<MobileOpenCuStatusLike> | null | undefined,
  localFallback?: boolean,
): MobileWindowMoveConsentViewState {
  const remoteVal = (cuStatus as { windowMoveConsentAlways?: unknown } | null | undefined)?.windowMoveConsentAlways;
  if (typeof remoteVal === "boolean") {
    return { state: remoteVal ? "enabled" : "disabled", checked: remoteVal, statusLabel: remoteVal ? "已开启" : "每次询问" };
  }
  if (typeof localFallback === "boolean") {
    return { state: localFallback ? "enabled" : "disabled", checked: localFallback, statusLabel: localFallback ? "已开启" : "每次询问" };
  }
  return { state: "unknown", checked: false, statusLabel: "未上报" };
}

export function isMobileUnsupportedWindowMoveConsentError(err: unknown): boolean {
  if (!err) return false;
  const rec = typeof err === "object" ? (err as { code?: unknown; message?: unknown }) : null;
  const code = typeof rec?.code === "string" ? rec.code.toLowerCase() : "";
  if (["unsupported", "unknown_method", "method_not_found", "not_implemented", "unimplemented", "offline"].includes(code)) {
    return true;
  }
  const msg = typeof rec?.message === "string" ? rec.message : String(err);
  return /unsupported|method\s+not\s+found|unknown\s+method|not\s+implemented|not\s+supported|offline|还没连上|未连接|暂不支持/i.test(msg);
}

/** Explicitly dispatched ONLY on direct user switch clicks — never silently. */
export async function dispatchMobileSetWindowMoveConsent(opts: {
  hostId: string | null;
  windowMoveConsentAlways: boolean;
  callRpc: (to: string, method: string, params: Record<string, unknown>, timeoutMs?: number) => Promise<unknown>;
}): Promise<MobileSetWindowMoveConsentResult> {
  if (!opts.hostId) {
    return { ok: false, supported: false, notice: MOBILE_WINDOW_MOVE_CONSENT_UNSUPPORTED_NOTICE };
  }
  try {
    const raw = await opts.callRpc(
      opts.hostId,
      "cu.setWindowMoveConsent",
      { actor: "user", windowMoveConsentAlways: opts.windowMoveConsentAlways },
      MOBILE_CONSENT_RPC_TIMEOUT_MS,
    );
    const res = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : null;
    if (
      res &&
      (res.unsupported === true ||
        res.supported === false ||
        (res.ok === false && isMobileUnsupportedWindowMoveConsentError({ code: res.code, message: res.note ?? res.error })))
    ) {
      return { ok: false, supported: false, notice: MOBILE_WINDOW_MOVE_CONSENT_UNSUPPORTED_NOTICE };
    }
    if (res && res.ok === false) {
      const detail = typeof res.note === "string" && res.note.trim() ? res.note.trim() : "设置窗口移入授权失败，请稍后重试";
      return { ok: false, supported: true, notice: detail };
    }
    const resolved =
      typeof res?.windowMoveConsentAlways === "boolean" ? res.windowMoveConsentAlways : opts.windowMoveConsentAlways;
    return {
      ok: true,
      windowMoveConsentAlways: resolved,
      supported: true,
      notice: resolved ? "已开启自动记住允许窗口移入助理桌面，随时可关闭撤销" : "已关闭自动记住，移窗前将继续询问",
    };
  } catch (err) {
    if (isMobileUnsupportedWindowMoveConsentError(err)) {
      return { ok: false, supported: false, notice: MOBILE_WINDOW_MOVE_CONSENT_UNSUPPORTED_NOTICE };
    }
    const detail = err instanceof Error && err.message.trim() ? err.message.trim() : "设置窗口移入授权失败，请稍后重试";
    return { ok: false, supported: true, notice: detail };
  }
}
