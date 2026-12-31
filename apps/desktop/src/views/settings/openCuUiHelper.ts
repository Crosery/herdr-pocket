/**
 * Pure presentation, state-machine, single-flight refresh, and window-move consent helpers
 * for Desktop OpenCU (`Daily-AC/opencu`, MIT).
 */
import type { RpcResult } from "@herdr-pocket/protocol";

export const WINDOW_MOVE_CONSENT_UNSUPPORTED_NOTICE =
  "该电脑端版本暂不支持自动记住，升级主机端后即可生效";

export const WINDOW_MOVE_CONSENT_SCOPE_SUBTITLE =
  "开启后电脑操控不再每次弹出移窗确认卡片；作用于本机当前用户的所有应用、会话与助理，可随时关闭撤销";

const WINDOW_MOVE_CONSENT_RPC_TIMEOUT_MS = 12_000;

export type OpenCuStatusLike = Pick<
  RpcResult<"cu.status">,
  | "enabled" | "installed" | "desktopReady" | "androidReady" | "runtimeMode" | "platform" | "arch"
  | "supported" | "backgroundControlSupported" | "agentDesktopSupported" | "androidAdbAvailable"
  | "version" | "latestVersion" | "updateAvailable" | "autoUpdateEnabled" | "installPath" | "source"
  | "upstream" | "note"
> & {
  refreshing?: boolean;
  windowMoveConsentAlways?: boolean;
  repairAction?: "enable_opencu" | "install_opencu";
  visionOcrReady?: boolean;
  ocrReady?: boolean;
  virtualDesktopReady?: boolean;
};

export type OpenCuDoctorCheck = RpcResult<"cu.doctor">["checks"][number];
export type OpenCuDoctorLike = Pick<RpcResult<"cu.doctor">, "ok" | "enabled" | "installed" | "platform" | "arch" | "checks">;
export type OpenCuRepairIntent = "setup" | "install" | "update" | "doctor";
export type OpenCuDiagnosisRecoveryAction = "setup_all" | "setup_agent_desktop" | "install" | "reinstall" | "doctor";
export type WindowMoveConsentStateKind = "enabled" | "disabled" | "unknown";

export interface OpenCuCapabilitiesSummary {
  engineLabel: string;
  visionOcrReady: boolean;
  visionOcrLabel: "文字识别就绪" | "等待开启";
  virtualDesktopReady: boolean;
  virtualDesktopLabel: "虚拟桌面就绪" | "等待就绪";
  refreshing: boolean;
  hasFailedChecks: boolean;
}

export interface OpenCuPrimaryActionModel {
  state: "offline" | "loading" | "not_ready" | "needs_repair" | "ready";
  ctaKind: "enable_and_ready" | "repair" | "ready" | "none";
  ctaLabel: "一键开启并就绪" | "一键修复" | "已就绪" | null;
  repairIntent?: OpenCuRepairIntent;
  badgeLabel: string;
  badgeTone: "mint" | "warn" | "neutral" | "blush";
  headline: string;
  description: string;
}

export interface OpenCuDiagnosisViewItem {
  id: string;
  label: string;
  status: OpenCuDoctorCheck["status"];
  plainDetail: string;
  fixCommand?: string;
  recoveryLabel?: string;
  recoveryAction?: OpenCuDiagnosisRecoveryAction;
}

export interface WindowMoveConsentViewState {
  state: WindowMoveConsentStateKind;
  checked: boolean;
  statusLabel: string;
}

export interface SetWindowMoveConsentResult {
  ok: boolean;
  windowMoveConsentAlways?: boolean;
  supported: boolean;
  notice: string;
}

export interface CuStatusRefreshCoalescer<T> {
  runForceRefresh: (hostId: string, fetcher: () => Promise<T | null>) => Promise<T | null>;
  hasInFlight: (hostId: string) => boolean;
}

/** Single-flight coalescer for `{ forceRefresh: true }` follow-up `cu.status` RPCs per host. */
export function createCuStatusRefreshCoalescer<T>(): CuStatusRefreshCoalescer<T> {
  const inflight = new Map<string, Promise<T | null>>();
  return {
    runForceRefresh(hostId, fetcher) {
      const existing = inflight.get(hostId);
      if (existing) return existing;
      const run = (async () => {
        try {
          return await fetcher();
        } catch {
          return null;
        }
      })().finally(() => {
        if (inflight.get(hostId) === run) inflight.delete(hostId);
      });
      inflight.set(hostId, run);
      return run;
    },
    hasInFlight: (hostId) => inflight.has(hostId),
  };
}

export function detectLiveOpenCuVersion(
  cuStatus: Partial<Pick<RpcResult<"cu.status">, "version" | "upstream">> | null | undefined,
): string | null {
  const live = cuStatus?.version?.trim() || cuStatus?.upstream?.version?.trim();
  const cleaned = live ? live.replace(/^v+/i, "").trim() : "";
  return cleaned || null;
}

export function resolveLiveOpenCuVersion(
  cuStatus: Partial<Pick<RpcResult<"cu.status">, "version" | "upstream">> | null | undefined,
  fallbackVersion = "0.9.2",
): string {
  return detectLiveOpenCuVersion(cuStatus) || fallbackVersion.replace(/^v+/i, "");
}

export function formatOpenCuCardMeta(
  upstreamName: string,
  cuStatus:
    | Pick<RpcResult<"cu.status">, "installed" | "version" | "upstream" | "runtimeMode" | "updateAvailable" | "latestVersion">
    | null
    | undefined,
): string {
  if (!cuStatus?.installed) return upstreamName;
  const parts = [upstreamName, `v${resolveLiveOpenCuVersion(cuStatus)}`];
  if (cuStatus.runtimeMode === "pure-swift") parts.push("原生 Swift 引擎");
  if (cuStatus.updateAvailable && cuStatus.latestVersion) {
    parts.push(`可更新至 v${cuStatus.latestVersion.replace(/^v+/i, "")}`);
  }
  return parts.join(" · ");
}

export function formatOpenCuEngineLabel(
  cuStatus: Partial<Pick<RpcResult<"cu.status">, "installed" | "version" | "upstream" | "runtimeMode">> | null | undefined,
): string {
  if (!cuStatus?.installed) return "尚未安装引擎";
  const detected = detectLiveOpenCuVersion(cuStatus);
  const engineKind = cuStatus.runtimeMode === "pure-swift" ? "原生引擎" : "本地引擎";
  return detected ? `v${detected} ${engineKind}` : `${engineKind}（版本检测中）`;
}

export function resolveOpenCuCapabilities(opts: {
  enabled: boolean;
  cuStatus: Partial<OpenCuStatusLike> | null | undefined;
  cuDoctor?: Partial<OpenCuDoctorLike> | null;
  needsSetup?: boolean;
}): OpenCuCapabilitiesSummary {
  const { enabled, cuStatus, cuDoctor, needsSetup = false } = opts;
  const checks = Array.isArray(cuDoctor?.checks) ? cuDoctor.checks : [];
  const hasFailedChecks = checks.some((c) => c.status !== "ok") || cuDoctor?.ok === false;
  const installed = Boolean(cuStatus?.installed);
  const desktopReady = installed && cuStatus?.desktopReady !== false;

  const explicitOcr =
    typeof cuStatus?.visionOcrReady === "boolean"
      ? cuStatus.visionOcrReady
      : typeof cuStatus?.ocrReady === "boolean"
        ? cuStatus.ocrReady
        : null;
  const ocrCheck = checks.find((c) => /ocr|vision|文字识别/i.test(`${c.id} ${c.label}`));
  const visionOcrReady =
    explicitOcr !== null
      ? explicitOcr
      : ocrCheck
        ? ocrCheck.status === "ok"
        : Boolean(installed && enabled && desktopReady && !needsSetup);

  const explicitVd = typeof cuStatus?.virtualDesktopReady === "boolean" ? cuStatus.virtualDesktopReady : null;
  const vdCheck = checks.find((c) => /agent_desktop|virtual_desktop|虚拟桌面/i.test(`${c.id} ${c.label}`));
  const virtualDesktopReady =
    explicitVd !== null
      ? explicitVd
      : vdCheck
        ? vdCheck.status === "ok" && Boolean(installed && enabled)
        : Boolean(installed && enabled && cuStatus?.agentDesktopSupported && desktopReady && !needsSetup);

  return {
    engineLabel: formatOpenCuEngineLabel(cuStatus),
    visionOcrReady,
    visionOcrLabel: visionOcrReady ? "文字识别就绪" : "等待开启",
    virtualDesktopReady,
    virtualDesktopLabel: virtualDesktopReady ? "虚拟桌面就绪" : "等待就绪",
    refreshing: cuStatus?.refreshing === true,
    hasFailedChecks,
  };
}

export function resolveOpenCuPrimaryAction(opts: {
  hostOnline: boolean;
  enabled: boolean;
  cuStatus: Partial<OpenCuStatusLike> | null | undefined;
  cuDoctor?: Partial<OpenCuDoctorLike> | null;
  needsSetup?: boolean;
  statusError?: string | null;
}): OpenCuPrimaryActionModel {
  const { hostOnline, enabled, cuStatus, cuDoctor, needsSetup = false, statusError } = opts;
  if (!hostOnline) {
    return {
      state: "offline", ctaKind: "none", ctaLabel: null, badgeLabel: "主机未在线", badgeTone: "neutral",
      headline: "连接在线电脑即可启用桌面操控",
      description: "目标电脑上线后，点击一次即可完成本地引擎安装与权限引导。",
    };
  }
  if (!cuStatus) {
    if (statusError) {
      return {
        state: "needs_repair", ctaKind: "repair", ctaLabel: "一键修复", repairIntent: "doctor",
        badgeLabel: "状态异常", badgeTone: "warn", headline: "暂未读取到主机桌面操控状态",
        description: "主机端可能尚未就绪或版本较旧，点击一键修复重新检测。",
      };
    }
    return {
      state: "loading", ctaKind: "none", ctaLabel: null, badgeLabel: "检测中", badgeTone: "neutral",
      headline: "正在检查主机桌面操控状态",
      description: "马上为您整理本地引擎、文字识别与后台虚拟桌面状态。",
    };
  }
  if (cuStatus.supported === false) {
    return {
      state: "needs_repair", ctaKind: "repair", ctaLabel: "一键修复", repairIntent: "doctor",
      badgeLabel: "环境受限", badgeTone: "warn", headline: "当前电脑环境暂未满足桌面操控条件",
      description: cuStatus.note || "点击一键修复运行环境诊断，查看具体原因与处理方式。",
    };
  }
  if (cuStatus.repairAction === "enable_opencu") {
    return {
      state: "not_ready", ctaKind: "enable_and_ready", ctaLabel: "一键开启并就绪",
      badgeLabel: "未开启", badgeTone: "neutral",
      headline: "本地引擎已就位，一键开启即可使用",
      description: "主机端已检测到桌面操控引擎，点击一次即可启用并就绪。",
    };
  }
  if (cuStatus.repairAction === "install_opencu") {
    if (!enabled || !cuStatus.installed) {
      return {
        state: "not_ready", ctaKind: "enable_and_ready", ctaLabel: "一键开启并就绪", repairIntent: "install",
        badgeLabel: "未安装", badgeTone: "neutral",
        headline: "开启本地桌面操控，免命令行一键安装就绪",
        description: "主机建议安装本地原生引擎并引导权限授权，点击一次即可完成。",
      };
    }
    return {
      state: "needs_repair", ctaKind: "repair", ctaLabel: "一键修复", repairIntent: "install",
      badgeLabel: "需修复", badgeTone: "warn",
      headline: "主机建议重新安装本地桌面操控引擎",
      description: "点击一键修复重新部署原生引擎并校验运行环境，无需手动操作命令行。",
    };
  }
  if (!enabled || !cuStatus.installed) {
    return {
      state: "not_ready", ctaKind: "enable_and_ready", ctaLabel: "一键开启并就绪",
      badgeLabel: !cuStatus.installed ? "未安装" : "未开启", badgeTone: "neutral",
      headline: !cuStatus.installed ? "开启本地桌面操控，免命令行一键就绪" : "本地引擎已就位，一键开启即可使用",
      description: !cuStatus.installed
        ? "自动启用能力、安装本地原生引擎并引导所需系统权限，全程无需手动输入命令。"
        : "开启后助理即可在后台虚拟桌面和文字识别加持下平稳完成电脑操作。",
    };
  }
  const checks = Array.isArray(cuDoctor?.checks) ? cuDoctor.checks : [];
  const hasDoctorFailure = cuDoctor?.ok === false || checks.some((c) => c.status !== "ok");
  const degraded = cuStatus.desktopReady === false;
  const latestVer = cuStatus.latestVersion?.trim().replace(/^v+/i, "") ?? "";
  const hasUpdate = Boolean(cuStatus.updateAvailable && latestVer);
  if (needsSetup || degraded || hasDoctorFailure || hasUpdate) {
    const repairIntent: OpenCuRepairIntent = degraded ? "install" : needsSetup ? "setup" : hasDoctorFailure ? "doctor" : "update";
    const headline = degraded
      ? "本地桌面操控引擎异常，可一键修复"
      : needsSetup
        ? "还差一步系统权限授权，点一下即可完成"
        : hasDoctorFailure
          ? "环境自检发现待处理项，可一键修复"
          : `检测到新版本 v${latestVer}，可一键升级`;
    const description = degraded
      ? "重新部署本地引擎并核验运行环境，恢复稳定操控体验。"
      : needsSetup
        ? "打开系统权限引导并自动检测授权状态，授权完成后立即生效。"
        : hasDoctorFailure
          ? "根据下方通俗诊断结果一键修复异常项，无需手动敲命令行。"
          : "升级本地原生引擎可获得更稳的文字识别与后台虚拟桌面表现。";
    return {
      state: "needs_repair", ctaKind: "repair", ctaLabel: "一键修复", repairIntent,
      badgeLabel: needsSetup ? "待授权" : hasUpdate && !degraded && !hasDoctorFailure ? "可升级" : "需修复",
      badgeTone: "warn", headline, description,
    };
  }
  return {
    state: "ready", ctaKind: "ready", ctaLabel: "已就绪", badgeLabel: "已就绪", badgeTone: "mint",
    headline: "本地桌面操控已就绪",
    description: "原生引擎、文字识别与后台虚拟桌面均已准备完成，可直接交由助理执行电脑任务。",
  };
}

export function formatOpenCuDiagnosisItem(chk: OpenCuDoctorCheck, platform?: string): OpenCuDiagnosisViewItem {
  const fixCommand = chk.fix?.trim() || undefined;
  if (chk.status === "ok") {
    return { id: chk.id, label: chk.label, status: chk.status, plainDetail: chk.detail, ...(fixCommand ? { fixCommand } : {}) };
  }
  const presets: Record<string, { plainDetail: string; recoveryLabel: string; recoveryAction: OpenCuDiagnosisRecoveryAction }> = {
    macos_permissions: { plainDetail: "请在系统设置中勾选辅助功能与屏幕录制权限，授权后会自动识别就绪。", recoveryLabel: "一键去授权", recoveryAction: "setup_all" },
    macos_codesign: { plainDetail: "本地应用签名校验未通过，重新安装原生引擎即可自动恢复。", recoveryLabel: "一键重装修复", recoveryAction: "reinstall" },
    runtime_installed: { plainDetail: "当前电脑尚未安装可用的桌面操控引擎，点击右侧按钮即可自动安装。", recoveryLabel: "一键安装", recoveryAction: "install" },
    windows_agent_desktop: { plainDetail: "尚未完成 Windows 后台虚拟桌面初始化，点击即可启动一次性向导。", recoveryLabel: "一键初始化", recoveryAction: "setup_agent_desktop" },
    windows_engine_doctor: {
      plainDetail: platform === "windows" ? "Windows 桌面引擎自检未通过，点击一键修复重新初始化。" : "桌面引擎自检未通过，点击一键修复或重新检测。",
      recoveryLabel: "一键修复",
      recoveryAction: "setup_all",
    },
    linux_engine_doctor: { plainDetail: "桌面引擎自检未通过，点击一键修复或重新检测。", recoveryLabel: "一键修复", recoveryAction: "setup_all" },
  };
  const preset = presets[chk.id];
  if (preset) return { id: chk.id, label: chk.label, status: chk.status, ...preset, ...(fixCommand ? { fixCommand } : {}) };
  const sanitizedDetail = chk.detail.replace(/`?(?:atma|hrp)\s+[^`，。；;\n]+`?/gi, "").trim();
  return {
    id: chk.id, label: chk.label, status: chk.status,
    plainDetail: sanitizedDetail || "检测到环境异常，可点击右侧按钮一键复检。",
    ...(fixCommand ? { fixCommand } : {}),
    recoveryLabel: "重新检测", recoveryAction: "doctor",
  };
}

/** `undefined` means unknown or hostd not yet upgraded — never treated as rejected. */
export function resolveWindowMoveConsentState(
  cuStatus: Partial<OpenCuStatusLike> | null | undefined,
  localFallback?: boolean,
): WindowMoveConsentViewState {
  const remoteVal = (cuStatus as { windowMoveConsentAlways?: unknown } | null | undefined)?.windowMoveConsentAlways;
  if (typeof remoteVal === "boolean") {
    return { state: remoteVal ? "enabled" : "disabled", checked: remoteVal, statusLabel: remoteVal ? "已开启" : "每次询问" };
  }
  if (typeof localFallback === "boolean") {
    return { state: localFallback ? "enabled" : "disabled", checked: localFallback, statusLabel: localFallback ? "已开启" : "每次询问" };
  }
  return { state: "unknown", checked: false, statusLabel: "未上报" };
}

export function readWindowMoveConsentAlways(
  cuStatus: Partial<OpenCuStatusLike> | null | undefined,
  localFallback?: boolean,
): boolean | undefined {
  const remoteVal = (cuStatus as { windowMoveConsentAlways?: unknown } | null | undefined)?.windowMoveConsentAlways;
  if (typeof remoteVal === "boolean") return remoteVal;
  return typeof localFallback === "boolean" ? localFallback : undefined;
}

export function isUnsupportedWindowMoveConsentError(err: unknown): boolean {
  if (!err) return false;
  const rec = typeof err === "object" ? (err as { code?: unknown; message?: unknown }) : null;
  const code = typeof rec?.code === "string" ? rec.code.toLowerCase() : "";
  if (["unsupported", "unknown_method", "method_not_found", "not_implemented", "unimplemented", "offline"].includes(code)) return true;
  const msg = typeof rec?.message === "string" ? rec.message : String(err);
  return /unsupported|method\s+not\s+found|unknown\s+method|not\s+implemented|not\s+supported|offline|还没连上|未连接|暂不支持/i.test(msg);
}

/** Explicitly dispatched ONLY on direct user switch clicks — never silently. */
export async function dispatchSetWindowMoveConsent(opts: {
  hostId: string;
  hostOnline: boolean;
  windowMoveConsentAlways: boolean;
  callRpc: (to: string, method: string, params: Record<string, unknown>, timeoutMs?: number) => Promise<unknown>;
}): Promise<SetWindowMoveConsentResult> {
  if (!opts.hostId || !opts.hostOnline) {
    return { ok: false, supported: false, notice: WINDOW_MOVE_CONSENT_UNSUPPORTED_NOTICE };
  }
  try {
    const raw = await opts.callRpc(
      opts.hostId,
      "cu.setWindowMoveConsent",
      { actor: "user", windowMoveConsentAlways: opts.windowMoveConsentAlways },
      WINDOW_MOVE_CONSENT_RPC_TIMEOUT_MS,
    );
    const res = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : null;
    if (
      res &&
      (res.unsupported === true ||
        res.supported === false ||
        (res.ok === false && isUnsupportedWindowMoveConsentError({ code: res.code, message: res.note ?? res.error })))
    ) {
      return { ok: false, supported: false, notice: WINDOW_MOVE_CONSENT_UNSUPPORTED_NOTICE };
    }
    if (res && res.ok === false) return { ok: false, supported: true, notice: WINDOW_MOVE_CONSENT_UNSUPPORTED_NOTICE };
    const resolved = typeof res?.windowMoveConsentAlways === "boolean" ? res.windowMoveConsentAlways : opts.windowMoveConsentAlways;
    return {
      ok: true,
      windowMoveConsentAlways: resolved,
      supported: true,
      notice: resolved ? "已开启自动记住允许窗口移入助理桌面，随时可关闭撤销" : "已关闭自动记住，移窗前将继续询问",
    };
  } catch {
    return { ok: false, supported: false, notice: WINDOW_MOVE_CONSENT_UNSUPPORTED_NOTICE };
  }
}
