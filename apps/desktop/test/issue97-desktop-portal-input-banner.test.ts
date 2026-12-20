import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  PORTAL_LINUX_WAYLAND_INSTALL_CMD,
  PORTAL_LINUX_X11_INSTALL_CMD,
  PORTAL_VIEW_ONLY_MISSING_INPUT_BADGE,
  type HostPortalCapabilities,
} from "@herdr-pocket/protocol";
import {
  requestDesktopRelayPortalStreamUrl,
  resolveDesktopPortalInputBanner,
} from "../src/lib/portalClient.ts";

function readDesktop(relPath: string): string {
  return readFileSync(new URL(`../${relPath}`, import.meta.url), "utf8");
}

test("Desktop PortalViewerModal banner distinguishes Linux missing input components from macOS Accessibility permissions", () => {
  // 1) Linux X11 missing xdotool -> missing_input_component banner with copyable apt command, NO macOS authorize button
  const linuxX11: HostPortalCapabilities = {
    platform: "linux",
    sessionType: "x11",
    desktopEnv: "Ubuntu X11",
    canListWindows: true,
    canCaptureWindow: true,
    canCaptureScreen: true,
    canInjectInput: false,
    hasCdpBrowser: false,
    inputUnavailableReason: "Linux X11 缺少输入注入工具 xdotool，当前仅支持查看画面。请在宿主机安装：sudo apt install -y xdotool",
    inputInstallCommand: PORTAL_LINUX_X11_INSTALL_CMD,
    notes: ["安装 xdotool 后支持 X11 远控鼠标与键盘输入"],
  };
  const x11Banner = resolveDesktopPortalInputBanner(linuxX11, "window");
  assert.equal(x11Banner.kind, "missing_input_component");
  assert.equal(x11Banner.showAuthorizeButton, false);
  assert.equal(x11Banner.viewOnlyBadge, true);
  assert.equal(x11Banner.badgeLabel, PORTAL_VIEW_ONLY_MISSING_INPUT_BADGE);
  assert.equal(x11Banner.installCommand, PORTAL_LINUX_X11_INSTALL_CMD);
  assert.match(x11Banner.message, /xdotool/);

  // Even if inputPermissionNote were leaked on Linux, macOS authorize button must stay suppressed
  const linuxWithAccidentalPermNote: HostPortalCapabilities = {
    ...linuxX11,
    inputPermissionNote: "需开启「辅助功能」权限",
  };
  const linuxSafeBanner = resolveDesktopPortalInputBanner(linuxWithAccidentalPermNote, "window");
  assert.equal(linuxSafeBanner.kind, "missing_input_component");
  assert.equal(linuxSafeBanner.showAuthorizeButton, false);

  // 2) Linux Wayland missing ydotool -> suggests ydotool install command
  const linuxWayland: HostPortalCapabilities = {
    platform: "linux",
    sessionType: "wayland-kde",
    canListWindows: true,
    canCaptureWindow: true,
    canCaptureScreen: true,
    canInjectInput: false,
    hasCdpBrowser: false,
    notes: ["安装 ydotool (与 ydotoold) 后支持 KDE Wayland 原生输入"],
  };
  const waylandBanner = resolveDesktopPortalInputBanner(linuxWayland, "window");
  assert.equal(waylandBanner.kind, "missing_input_component");
  assert.equal(waylandBanner.showAuthorizeButton, false);
  assert.equal(waylandBanner.installCommand, PORTAL_LINUX_WAYLAND_INSTALL_CMD);

  // 3) Linux Headless -> view-only missing component with null installCommand
  const linuxHeadless: HostPortalCapabilities = {
    platform: "linux",
    sessionType: "headless",
    canListWindows: false,
    canCaptureWindow: false,
    canCaptureScreen: false,
    canInjectInput: false,
    hasCdpBrowser: true,
    notes: ["当前 Linux 无图形会话 (Headless)"],
  };
  const headlessBanner = resolveDesktopPortalInputBanner(linuxHeadless, "window");
  assert.equal(headlessBanner.kind, "missing_input_component");
  assert.equal(headlessBanner.installCommand, null);
  assert.equal(headlessBanner.showAuthorizeButton, false);

  // 4) macOS with inputPermissionNote -> macos_accessibility with authorize button preserved
  const macHost: HostPortalCapabilities = {
    platform: "darwin",
    sessionType: "macos",
    canListWindows: true,
    canCaptureWindow: true,
    canCaptureScreen: true,
    canInjectInput: true,
    hasCdpBrowser: true,
    inputPermissionNote: "需开启「辅助功能」权限以支持远程鼠标移动、点击、拖拽与键盘控制",
  };
  const macBanner = resolveDesktopPortalInputBanner(macHost, "window");
  assert.equal(macBanner.kind, "macos_accessibility");
  assert.equal(macBanner.showAuthorizeButton, true);
  assert.match(macBanner.message, /辅助功能/);

  // 5) Browser portals (CDP) do not show OS window missing-input warnings
  assert.equal(resolveDesktopPortalInputBanner(linuxX11, "browser").kind, "none");

  // 6) Source-level verification that PortalViewerModal renders both banners, copy command, and disabled mode controls cleanly
  const modalSrc = readDesktop("src/components/PortalViewerModal.tsx");
  assert.match(modalSrc, /resolveDesktopPortalInputBanner/);
  assert.match(modalSrc, /inputBanner\.kind === "macos_accessibility"/);
  assert.match(modalSrc, /inputBanner\.kind === "missing_input_component"/);
  assert.match(modalSrc, /复制安装命令/);
  assert.match(modalSrc, /inputBanner\.badgeLabel/);
  // P2-2: pointer & trackpad mode buttons must be explicitly disabled when host lacks input components
  assert.match(
    modalSrc,
    /<button(?![^>]*<\/button>)[\s\S]*?disabled=\{inputMissingComponent\}(?:(?!<\/button>)[\s\S])*?<span>指针<\/span>/,
    "pointer mode button must be disabled when inputMissingComponent is true",
  );
  assert.match(
    modalSrc,
    /<button(?![^>]*<\/button>)[\s\S]*?disabled=\{inputMissingComponent\}(?:(?!<\/button>)[\s\S])*?<span>触控板<\/span>/,
    "trackpad mode button must be disabled when inputMissingComponent is true",
  );

  // P2-1: WorkbenchView LAN HEAD probe uses independent probeCtrl so Relay stream session retains live unmount signal
  const workbenchSrc = readDesktop("src/views/WorkbenchView.tsx");
  const probeStart = workbenchSrc.indexOf("const probeCtrl = new AbortController();");
  assert.ok(probeStart >= 0, "WorkbenchView must construct an independent probeCtrl for LAN probe timeout");
  const probeBlock = workbenchSrc.slice(probeStart, probeStart + 2_200);
  assert.match(probeBlock, /setTimeout\(\(\) => probeCtrl\.abort\(\)/);
  assert.match(probeBlock, /method:\s*"HEAD",\s*signal:\s*probeCtrl\.signal/);
  assert.match(probeBlock, /requestDesktopRelayPortalStreamUrl\([\s\S]*?signal:\s*ctrl\.signal/);
});

test("Desktop requestDesktopRelayPortalStreamUrl mints opaque Range URLs, blocks Bearer leaks, and falls back on legacy 404", async () => {
  const token = "hp_desktop_secret_token_xyz";
  const okUrl = await requestDesktopRelayPortalStreamUrl({
    server: "https://pocket.example.com",
    token,
    deviceId: "host-linux",
    agent: "host-linux/hc:1",
    path: "/workspace/demo/recording.mp4",
    fetchFn: (async () =>
      new Response(
        JSON.stringify({
          streamUrl: "/v1/portal-fs/stream/opaque_token_12345678901234567890123456789012/recording.mp4",
          size: 200 * 1024 * 1024,
          mime: "video/mp4",
          name: "recording.mp4",
          expiresAt: Date.now() + 900_000,
        }),
        { status: 200 },
      )) as typeof fetch,
  });
  assert.equal(
    okUrl,
    "https://pocket.example.com/v1/portal-fs/stream/opaque_token_12345678901234567890123456789012/recording.mp4",
  );
  assert.equal(okUrl!.includes(token), false);

  const legacyFallback = await requestDesktopRelayPortalStreamUrl({
    server: "https://pocket.example.com",
    token,
    deviceId: "host-linux",
    path: "/workspace/demo/recording.mp4",
    fetchFn: (async () => new Response("not found", { status: 404 })) as typeof fetch,
  });
  assert.equal(legacyFallback, null);

  const leakedRejected = await requestDesktopRelayPortalStreamUrl({
    server: "https://pocket.example.com",
    token,
    deviceId: "host-linux",
    path: "/workspace/demo/recording.mp4",
    fetchFn: (async () =>
      new Response(JSON.stringify({ streamUrl: `/v1/portal-fs/stream/${token}/recording.mp4` }), { status: 200 })) as typeof fetch,
  });
  assert.equal(leakedRejected, null);
});
