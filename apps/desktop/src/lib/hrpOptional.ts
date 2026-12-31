/**
 * Purely opt-in CLI & dynamic index Skill helper snippets and 1-click readiness helpers for Atmamis (`atma` / `hrp`).
 *
 * Design rules:
 * - Never auto-installs any CLI or Skill; never nags.
 * - Pure TypeScript (zero DOM/Tauri imports) so Node tests can import directly.
 */
import type {
  HrpSkillInstallResult,
  HrpSkillStatusReport,
  RpcMethods,
} from "@herdr-pocket/protocol";

export const AI_BROWSER_CLI_HINT_DISMISSED_KEY = "herdr-pocket-ai-browser-cli-hint-dismissed-v1";

/** Default RPC timeout for querying host `hrp` skill readiness status. */
export const SKILL_STATUS_RPC_TIMEOUT_MS = 8_000;
/** Default RPC timeout for one-click `hrp` skill installation across detected local tools. */
export const SKILL_INSTALL_RPC_TIMEOUT_MS = 12_000;

export const HRP_NO_SERVICE_INSTALL_POSIX =
  "curl -fsSL https://raw.githubusercontent.com/atmamis/atmamis/main/scripts/install-host.sh | bash -s -- --no-service";

export const HRP_NO_SERVICE_INSTALL_WIN =
  "& ([scriptblock]::Create((irm https://raw.githubusercontent.com/atmamis/atmamis/main/scripts/install-host.ps1))) -NoService";

export function hrpNoServiceInstallCommand(platform?: string): string {
  return platform === "windows" ? HRP_NO_SERVICE_INSTALL_WIN : HRP_NO_SERVICE_INSTALL_POSIX;
}

export interface PrimaryCliDisplayInfo {
  cliPath: string | null;
  usingLegacyOnlyCli: boolean;
}

/** Resolves the primary CLI path shown/revealed/copied in Settings, preferring `atma` over legacy `hrp`. */
export function resolvePrimaryCliDisplay(
  status: { atmaPath?: string | null; hrpPath?: string | null; legacyPath?: string | null } | null | undefined,
): PrimaryCliDisplayInfo {
  const cliPath = status?.atmaPath || status?.hrpPath || status?.legacyPath || null;
  return {
    cliPath,
    usingLegacyOnlyCli: Boolean(cliPath && !status?.atmaPath),
  };
}

/** User-facing CLI dependency name in Settings (maps legacy `herdr-pocket` id to primary `atma`). */
export function localDepDisplayName(depId: string): string {
  if (depId === "herdr-pocket") return "atma";
  if (depId === "uniflo") return "Uniflo";
  return depId;
}

export interface HrpCommandSnippet {
  id: string;
  label: string;
  command: string;
  note: string;
}

export const AI_BROWSER_HRP_SNIPPETS: readonly HrpCommandSnippet[] = [
  {
    id: "cli-install",
    label: "按需安装 atma CLI",
    command: HRP_NO_SERVICE_INSTALL_POSIX,
    note: "仅安装 atma 命令（保留 hrp / herdr-pocket 兼容别名），不会强制注册后台服务",
  },
  {
    id: "skill-install",
    label: "按需安装命令行技能",
    command: "atma skill install",
    note: "安装 atma 技能入口，仅在使用 atma 或已启用插件时触发（旧 hrp 已废弃，仅作兼容）",
  },
  {
    id: "skill-sync",
    label: "同步命令行技能",
    command: "atma skill sync",
    note: "插件开关变更后，刷新已安装的技能文件（不会自动安装）",
  },
  {
    id: "browser-status",
    label: "查看浏览器插件总览与状态",
    command: "atma plugin browser && atma plugin browser status",
    note: "查看 AI 浏览器命令清单、当前空间、页签与内核状态（兼容 hrp）",
  },
  {
    id: "browser-open-snapshot",
    label: "打开并获取页面快照",
    command: "atma plugin browser open https://example.com && atma plugin browser snapshot",
    note: "通过终端驱动与桌面端共享的同一浏览器空间",
  },
];

interface MinimalStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

function defaultStorage(): MinimalStorage | null {
  try {
    return typeof localStorage !== "undefined" ? localStorage : null;
  } catch {
    return null;
  }
}

export function isAiBrowserCliHintDismissed(store: MinimalStorage | null = defaultStorage()): boolean {
  try {
    return store?.getItem(AI_BROWSER_CLI_HINT_DISMISSED_KEY) === "1";
  } catch {
    return false;
  }
}

export function dismissAiBrowserCliHint(store: MinimalStorage | null = defaultStorage()): void {
  try {
    store?.setItem(AI_BROWSER_CLI_HINT_DISMISSED_KEY, "1");
  } catch {
    // ignore storage errors in restricted environments
  }
}

export function resetAiBrowserCliHint(store: MinimalStorage | null = defaultStorage()): void {
  try {
    store?.removeItem(AI_BROWSER_CLI_HINT_DISMISSED_KEY);
  } catch {
    // ignore storage errors
  }
}

export function shouldShowAiBrowserCliHelper(opts: { installed: boolean; dismissed: boolean }): boolean {
  return opts.installed && !opts.dismissed;
}

export type HrpSkillReadinessTone = "ready" | "pending" | "partial" | "unavailable";

export interface HrpSkillReadinessSummary {
  ready: boolean;
  tone: HrpSkillReadinessTone;
  /** Short plain-language Chinese headline for the 1-click strip. */
  headline: string;
  /** Short plain-language Chinese explanation of active plugins or next click. */
  detail: string;
  /** Primary 1-click button label. */
  actionLabel: string;
  /** True when one click will install or refresh at least one local tool. */
  needsSync: boolean;
  detectedCount: number;
  readyCount: number;
  pendingCount: number;
  customCount: number;
  cliReachable: boolean;
  enabledPlugins: string[];
}

function humanPluginLabel(id: string, fallback: string): string {
  if (id === "ai-browser") return "AI 浏览器";
  if (id === "computer-use") return "电脑与手机操作";
  return fallback;
}

/**
 * Produces a plain-language Chinese readiness summary for Desktop plugin panels so
 * users can understand and trigger 1-click Agent Skill indexing without terminal commands.
 */
export function summarizeHrpSkillReadiness(
  status: HrpSkillStatusReport | null | undefined,
): HrpSkillReadinessSummary {
  if (!status) {
    return {
      ready: false,
      tone: "unavailable",
      headline: "正在检测本地 Agent 技能状态",
      detail: "连接主机后即可一键同步，无需手动输入终端命令",
      actionLabel: "一键同步技能",
      needsSync: true,
      detectedCount: 0,
      readyCount: 0,
      pendingCount: 0,
      customCount: 0,
      cliReachable: false,
      enabledPlugins: [],
    };
  }

  const customCount = status.targets.filter((t) => t.detected && t.custom).length;
  const enabledPlugins = status.indexedPlugins
    .filter((p) => p.enabled)
    .map((p) => humanPluginLabel(p.id, p.cliName));
  const customSuffix = customCount > 0 ? `，已保留 ${customCount} 份手动编写文件` : "";

  if (status.allDetectedReady) {
    const headline =
      status.readyCount > 0
        ? `Agent 技能已就绪（已同步 ${status.readyCount} 个本地工具）`
        : `已保留本机自定义 Agent 技能（${customCount} 个本地工具）`;
    const detail =
      enabledPlugins.length > 0
        ? `已接入 ${enabledPlugins.join("、")}${customSuffix}`
        : `基础协同与插件索引已就绪，启用插件后自动刷新${customSuffix}`;
    return {
      ready: true,
      tone: "ready",
      headline,
      detail,
      actionLabel: "重新同步",
      needsSync: false,
      detectedCount: status.detectedCount,
      readyCount: status.readyCount,
      pendingCount: status.pendingCount,
      customCount,
      cliReachable: status.cliReachable,
      enabledPlugins,
    };
  }

  if (status.detectedCount === 0) {
    return {
      ready: false,
      tone: "pending",
      headline: "待一键启用（将写入通用技能目录）",
      detail: "无需终端命令，点一次即可让本地 AI 编程工具自动发现已启用插件",
      actionLabel: "一键启用技能",
      needsSync: true,
      detectedCount: 0,
      readyCount: status.readyCount,
      pendingCount: status.pendingCount,
      customCount,
      cliReachable: status.cliReachable,
      enabledPlugins,
    };
  }

  const isPartial = status.readyCount > 0;
  const headline = isPartial
    ? `部分本地工具待同步（已就绪 ${status.readyCount}/${status.detectedCount}）`
    : `待一键同步（检测到 ${status.detectedCount} 个本地工具）`;
  const detail =
    enabledPlugins.length > 0
      ? `点一次即可同步 ${enabledPlugins.join("、")} 索引，不会覆盖手动编写文件`
      : "点一次即可同步到全部已检测到的本地工具，不会覆盖手动编写文件";

  return {
    ready: false,
    tone: isPartial ? "partial" : "pending",
    headline,
    detail,
    actionLabel: "一键同步技能",
    needsSync: true,
    detectedCount: status.detectedCount,
    readyCount: status.readyCount,
    pendingCount: status.pendingCount,
    customCount,
    cliReachable: status.cliReachable,
    enabledPlugins,
  };
}

export type SkillRpcInvoker = <M extends "skill.status" | "skill.install">(
  hostId: string,
  method: M,
  params: RpcMethods[M]["params"],
  timeoutMs?: number,
) => Promise<RpcMethods[M]["result"]>;

/** Queries a host's live `hrp` CLI & Agent Skill readiness status over RPC. */
export async function fetchHostHrpSkillStatus(
  invokeRpc: SkillRpcInvoker,
  hostId: string,
  timeoutMs = SKILL_STATUS_RPC_TIMEOUT_MS,
): Promise<HrpSkillStatusReport> {
  return await invokeRpc(hostId, "skill.status", {}, timeoutMs);
}

/** Triggers explicit 1-click installation/refresh of the `hrp` Skill across detected harnesses on a host. */
export async function installHostHrpSkillOneClick(
  invokeRpc: SkillRpcInvoker,
  hostId: string,
  opts?: { harness?: string; timeoutMs?: number },
): Promise<HrpSkillInstallResult> {
  return await invokeRpc(
    hostId,
    "skill.install",
    {
      ...(opts?.harness ? { harness: opts.harness } : {}),
      actor: "user",
    },
    opts?.timeoutMs ?? SKILL_INSTALL_RPC_TIMEOUT_MS,
  );
}
