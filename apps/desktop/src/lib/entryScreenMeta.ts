import {
  isManagedOfficialServerUrl,
  isSameOfficialRelayServer,
  readOfficialRelayUrl,
} from "@herdr-pocket/protocol";
import type { RecognizedWebDevice } from "./h5Identity";

export type AccountServerKind = "official" | "local" | "self_hosted" | "unset";

export interface AccountServerClassification {
  kind: AccountServerKind;
  host: string;
  /** Short 1-line destination badge shown once in the entry header (e.g. `自建中继 · 127.0.0.1:8787`). */
  shortLabel: string;
  heading: string;
}

export interface H5InstallCopy {
  isDesktop: boolean;
  standaloneTitle: string;
  standaloneAbout: string;
  compactTitle: string;
  compactDesc: string;
  rowTitle: string;
  rowAbout: string;
  ctaLabel: string;
  modalTitle: string;
  guideLabel: string;
  steps: string[];
}

function isLocalOrLanHostname(rawHost: string): boolean {
  const host = rawHost.toLowerCase().replace(/^\[|\]$/g, "");
  if (
    host === "localhost" ||
    host === "::1" ||
    host.endsWith(".local") ||
    host.endsWith(".lan") ||
    host.endsWith(".internal")
  ) {
    return true;
  }
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return false;
  const a = Number(m[1]);
  const b = Number(m[2]);
  if (a === 127 || a === 10) return true;
  if (a === 192 && b === 168) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  return false;
}

/**
 * Classifies the target server URL into a single concise destination label so local/LAN
 * and custom self-hosted `/app/` pages are cleanly distinguished without duplicating the
 * host address or claiming unverified OAuth providers.
 */
export function classifyAccountServerTarget(serverUrl?: string | null): AccountServerClassification {
  const raw = serverUrl?.trim() ?? "";
  if (!raw) {
    return {
      kind: "unset",
      host: "",
      shortLabel: "",
      heading: "服务器账号登录",
    };
  }
  let host = raw.replace(/^https?:\/\//i, "").replace(/\/.*$/, "");
  let hostname = host;
  try {
    const parsed = new URL(raw);
    host = parsed.host;
    hostname = parsed.hostname;
  } catch {
    hostname = host.replace(/:\d+$/, "");
  }
  if (isSameOfficialRelayServer(raw, readOfficialRelayUrl()) || isManagedOfficialServerUrl(raw)) {
    return {
      kind: "official",
      host,
      shortLabel: `官方节点 · ${host}`,
      heading: "官方服务器登录",
    };
  }
  if (isLocalOrLanHostname(hostname)) {
    return {
      kind: "local",
      host,
      shortLabel: `自建中继 · ${host}`,
      heading: "服务器账号登录",
    };
  }
  return {
    kind: "self_hosted",
    host,
    shortLabel: `当前服务 · ${host}`,
    heading: "服务器账号登录",
  };
}

/**
 * Resolves platform-accurate PWA install copy so desktop browsers (Mac / Windows / Linux)
 * never tell users to install a "手机桌面应用" or add to a phone home screen.
 */
export function resolveH5InstallCopy(
  dev: RecognizedWebDevice,
  ua: string,
  canPromptInstall: boolean,
): H5InstallCopy {
  if (dev.formFactor === "desktop") {
    const isMacSafari = dev.platform === "h5-macos" && dev.browserLabel === "Safari";
    return {
      isDesktop: true,
      standaloneTitle: "桌面应用窗口",
      standaloneAbout: "当前正以独立桌面应用窗口运行 Atmamis",
      compactTitle: "安装为桌面应用（独立窗口）",
      compactDesc: "独立窗口启动，不占浏览器标签页。",
      rowTitle: "安装为桌面应用",
      rowAbout: "以独立桌面窗口启动 Atmamis，直接通过通行密钥恢复原身份",
      ctaLabel: canPromptInstall ? "安装桌面应用" : "安装到桌面",
      modalTitle: "安装 Atmamis 桌面应用",
      guideLabel: isMacSafari
        ? "在 Mac Safari 中添加到程序坞"
        : `在 ${dev.osLabel} ${dev.browserLabel} 中安装为独立桌面应用`,
      steps: isMacSafari
        ? [
            "点击顶部菜单栏「文件」→「添加到程序坞…」（或点地址栏右侧分享按钮选择「添加到程序坞」）。",
            "确认名称后点击「添加」，Atmamis 会以独立应用图标出现在程序坞中。",
            "以后直接从程序坞启动即可独立窗口运行，并通过通行密钥一键恢复原身份。",
          ]
        : [
            "点击浏览器地址栏右侧的「安装」图标，或打开浏览器右上角菜单。",
            "选择「安装 Atmamis」「将页面作为应用安装」或「投放、保存和分享 → 安装页面为应用」。",
            "安装后即可作为独立桌面窗口运行，不占浏览器标签页，并可通过通行密钥一键恢复原身份。",
          ],
    };
  }

  const inAppBrowser = /micromessenger|lark|feishu|dingtalk/i.test(ua);
  const isIosLike = dev.platform === "h5-ios" || dev.platform === "h5-ipados";
  const guide = inAppBrowser
    ? {
        label: "先在系统浏览器中打开再安装",
        steps: [
          "点右上角菜单，选择「在默认浏览器中打开」（iPhone/iPad 请选 Safari）。",
          "打开系统浏览器页面后，点击底部的「添加到主屏幕」或浏览器菜单里的「安装应用」。",
          "以后直接从手机桌面图标全屏启动，点「通行密钥登录」即可无缝回到当前身份。",
        ],
      }
    : isIosLike
      ? {
          label: "iPhone / iPad 添加到主屏幕",
          steps: [
            "点击 Safari 底部（或顶部）的「分享」图标（方框加向上箭头）。",
            "在弹出菜单中向下滑动，点击「添加到主屏幕」，再点右上角「添加」。",
            "回到手机桌面点击 Atmamis 图标打开，即可无地址栏全屏运行，并通过通行密钥一键恢复原身份。",
          ],
        }
      : {
          label: "在手机浏览器里安装为桌面应用",
          steps: [
            "点浏览器右上角（或底部）菜单按钮。",
            "选择「安装应用」「安装 Atmamis」或「添加到主屏幕」。",
            "添加到手机桌面后即可全屏独立运行，打开后点击「通行密钥登录」即可直连原身份。",
          ],
        };

  return {
    isDesktop: false,
    standaloneTitle: "手机桌面应用",
    standaloneAbout: "当前正从主屏幕独立全屏窗口运行 Atmamis",
    compactTitle: "装成手机桌面应用（无地址栏全屏）",
    compactDesc: "添加到主屏幕后全屏启动，不占标签页。",
    rowTitle: "装成手机桌面应用",
    rowAbout: "添加到手机主屏幕后可全屏独立打开，直接通过通行密钥恢复原身份",
    ctaLabel: canPromptInstall ? "安装到桌面" : "添加到主屏幕",
    modalTitle: "把 Atmamis 加到手机桌面",
    guideLabel: guide.label,
    steps: guide.steps,
  };
}
