/**
 * Desktop Settings 4-group navigation metadata, search filtering, and
 * progressive-disclosure visibility predicates.
 *
 * Preserves all 15 setting sections across the 4 clear user-goal groups
 * while hiding dependent child controls whenever their master toggle is off.
 */

import type { ComponentType } from "react";
import {
  AppWindow,
  Bell,
  Blocks,
  Cpu,
  FlaskConical,
  Gauge,
  Info,
  Keyboard,
  Mic,
  Palette,
  RefreshCw,
  ScrollText,
  Server,
  Shield,
  Sparkles,
} from "lucide-react";
import { detectPlatform } from "../../lib/bridge";
import { lookSettings } from "../../lib/interactionScope";
import type { FrameSection } from "../../shell/shellStore";

export interface SettingsNavItem {
  id: FrameSection;
  title: string;
  subtitle: string;
  keys: string;
  icon: ComponentType<{ size?: number }>;
}

export interface SettingsNavGroup {
  label: string;
  items: SettingsNavItem[];
}

export const SETTINGS_NAV_GROUP_LABELS = [
  "体验",
  "设备与连接",
  "助理与扩展",
  "维护",
] as const;

export function buildSettingsNavGroups(
  platform: string = detectPlatform(),
): SettingsNavGroup[] {
  const isDesktop = platform === "macos" || platform === "windows" || platform === "linux";
  return [
    {
      label: "体验",
      items: [
        {
          id: "look",
          title: "外观",
          subtitle: "主题、图标、状态样式、字号与布局",
          keys: `主题 浅色 暗色 图标 文件图标 状态 样式 指示器 皮肤 字号 字体 终端 侧边栏 小窗 轮次刻度 空间组合 免确认 空闲关闭 theme icon status indicator skin font ${lookSettings(isDesktop)}`,
          icon: Palette,
        },
        {
          id: "keyboard",
          title: "键盘",
          subtitle: "全局快捷键与操作热键",
          keys: "快捷键 热键 shortcut keybind",
          icon: Keyboard,
        },
        {
          id: "alerts",
          title: "提醒",
          subtitle: "桌面通知与任务完成提示音",
          keys: "通知 提示音 静音 alert sound",
          icon: Bell,
        },
      ],
    },
    {
      label: "设备与连接",
      items: [
        {
          id: "machines",
          title: "电脑与中继",
          subtitle: "本机服务、远程桌面、手机配对与空间同步",
          keys: "重启 自动恢复 自动继续 中断 运行中会话 恢复范围 主机 设备 扫码 空间同步 迁移 中转 服务器 relay host cli atma hrp skill 命令行 技能 工作区导入 蜂群 dsh",
          icon: Server,
        },
        {
          id: "quotas",
          title: "订阅与额度",
          subtitle: "多设备 OAuth 订阅、实时额度、账号快切与自动容灾",
          keys: "订阅 额度 用量 余额 预警 配额 切号 换号 自动切换 登录 quota usage oauth claude codex copilot agy kimi minimax openrouter deepseek gemini",
          icon: Gauge,
        },
        {
          id: "browser",
          title: "浏览器与文件",
          subtitle: "内置浏览器主页、Cookie 导入与文件树选项",
          keys: "主页 Cookie 隐藏文件 browser",
          icon: AppWindow,
        },
        {
          id: "privacy",
          title: "隐私",
          subtitle: "系统权限与本地数据边界",
          keys: "权限 脱敏 隐私 privacy",
          icon: Shield,
        },
      ],
    },
    {
      label: "助理与扩展",
      items: [
        {
          id: "assistant",
          title: "小羊助理",
          subtitle: "模型、服务商、提示词与记忆",
          keys: "文字模型 服务商 扫描 音色 提示词 记忆 记忆网 联想 assistant model provider memory mesh",
          icon: Sparkles,
        },
        {
          id: "voice",
          title: "语音唤醒与声纹",
          subtitle: "本地降噪、人声增强、声纹过滤与实时试听",
          keys: "降噪 主动降噪 人声 响度 清晰度 声纹 耳返 试听 过滤 通话 voice",
          icon: Mic,
        },
        {
          id: "plugins",
          title: "扩展市场",
          subtitle: "主题、图标与插件",
          keys: "插件中心 扩展 插件 主题 图标 文件图标 配色 商店 Herdr Uniflo 浏览器 Webhook 飞书 行动链 action-chain 快决策 决策模型 基准 Gruvbox Catppuccin Material Seti Symbols extension plugin theme icon",
          icon: Blocks,
        },
      ],
    },
    {
      label: "维护",
      items: [
        {
          id: "performance",
          title: "性能与资源",
          subtitle: "内存占用、帧率与省电策略",
          keys: "省电 内存 CPU 缓存 perf",
          icon: Cpu,
        },
        {
          id: "logs",
          title: "日志与诊断",
          subtitle: "客户端与中继运行日志排查",
          keys: "导出 服务器日志 诊断 log",
          icon: ScrollText,
        },
        {
          id: "updates",
          title: "更新",
          subtitle: "桌面端与本机工具版本检查",
          keys: "版本 镜像 组件 升级 update",
          icon: RefreshCw,
        },
        {
          id: "experimental",
          title: "实验性功能",
          subtitle: "动态形象工坊与伙伴",
          keys: "实验 atma hrp 协作 自动 skill 跨会话 蜂群 swarm dsh-tui space group 空间组合 动态形象 工坊 头像 伙伴 茶会 teahouse 加密 群聊 experimental",
          icon: FlaskConical,
        },
        {
          id: "about",
          title: "关于",
          subtitle: "版本信息、设置文件位置与新手引导",
          keys: "版本 设置文件 新手引导 about",
          icon: Info,
        },
      ],
    },
  ];
}

export function filterSettingsNavGroups(
  groups: readonly SettingsNavGroup[],
  rawQuery: string,
): SettingsNavGroup[] {
  const q = rawQuery.trim().toLowerCase();
  if (!q) return [...groups];
  return groups
    .map((group) => ({
      label: group.label,
      items: group.items.filter(
        (it) =>
          it.title.toLowerCase().includes(q) ||
          it.subtitle.toLowerCase().includes(q) ||
          it.keys.toLowerCase().includes(q),
      ),
    }))
    .filter((group) => group.items.length > 0);
}

export interface NotificationsDisclosureState {
  showFocusSuppress: boolean;
  showPermissionRow: boolean;
  showSoundGallery: boolean;
  showLongTaskChime: boolean;
}

/**
 * Progressive disclosure for `NotificationsPane`: hides focus-suppression when
 * notifications are off, and hides the sound gallery & long-task sub-toggle when
 * alert sounds are off.
 */
export function resolveNotificationsDisclosure(input: {
  notificationsOn: boolean;
  alertSound: boolean;
  permission?: string | null;
}): NotificationsDisclosureState {
  return {
    showFocusSuppress: input.notificationsOn,
    showPermissionRow: input.notificationsOn || input.permission === "denied",
    showSoundGallery: input.alertSound,
    showLongTaskChime: input.alertSound,
  };
}

export interface BrowserCookieDisclosureState {
  showCookieControls: boolean;
  showAutoImportSource: boolean;
}

/**
 * Progressive disclosure for `BrowserPane` cookie sync: hides source selection
 * when cookie import is off or automatic cookie sync is disabled.
 */
export function resolveBrowserCookieDisclosure(input: {
  cookieImport: string;
  autoImportCookies: boolean;
}): BrowserCookieDisclosureState {
  const enabled = input.cookieImport !== "off";
  return {
    showCookieControls: enabled,
    showAutoImportSource: enabled && input.autoImportCookies,
  };
}

export interface QuotaAlertsDisclosureState {
  showThresholdRow: boolean;
}

/** Progressive disclosure for `QuotasPane`: hides threshold selector when alerts are off. */
export function resolveQuotaAlertsDisclosure(input: {
  alertsEnabled: boolean;
}): QuotaAlertsDisclosureState {
  return { showThresholdRow: input.alertsEnabled };
}
