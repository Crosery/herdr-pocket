/**
 * Purely opt-in CLI & minimal Skill helper snippets for the installed AI Browser plugin.
 *
 * Design rules:
 * - Never auto-installs any CLI or Skill; never nags.
 * - Shown ONLY inside an installed `ai-browser` plugin card, and permanently dismissible.
 */

export const AI_BROWSER_CLI_HINT_DISMISSED_KEY = "herdr-pocket-ai-browser-cli-hint-dismissed-v1";

export interface HrpCommandSnippet {
  id: string;
  label: string;
  command: string;
  note: string;
}

export const AI_BROWSER_HRP_SNIPPETS: readonly HrpCommandSnippet[] = [
  {
    id: "cli-install",
    label: "按需安装 hrp CLI",
    command: "curl -fsSL https://raw.githubusercontent.com/Crosery/herdr-pocket/main/scripts/install-host.sh | bash -s -- --no-service",
    note: "仅安装 hrp 命令（保留 herdr-pocket 兼容别名），不会强制注册后台服务",
  },
  {
    id: "skill-install",
    label: "按需安装极简 Skill",
    command: "hrp skill install",
    note: "少于 40 行，仅在显式调用 hrp 或浏览器时触发；可用 hrp skill uninstall 移除",
  },
  {
    id: "browser-status",
    label: "查看浏览器状态",
    command: "hrp plugin browser status",
    note: "检查当前空间、页签与内核状态",
  },
  {
    id: "browser-open-snapshot",
    label: "打开并获取页面快照",
    command: "hrp plugin browser open https://example.com && hrp plugin browser snapshot",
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
