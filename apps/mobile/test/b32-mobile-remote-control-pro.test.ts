/**
 * Deterministic Unit, PBT & Interactive React Render Suite (B32):
 * Mobile Remote Control Pro + External Open-Source Remote Desktop Direct-Connect.
 *
 * Covers:
 * 1. Remote desktop URL builders & address ranking (`lan_first` vs `vpn_first`, NetBird priority,
 *    IPv6 authority bracketing, Moonlight/Sunshine `:47990` PIN pairing, RustDesk peerId & `:21118`
 *    direct IP, VNC `:5900`, RDP `:3389`, and `app.json` `LSApplicationQueriesSchemes` compliance).
 * 2. Trackpad cursor acceleration + adjustable sensitivity (`0.65x` .. `1.85x`), boundary clamping,
 *    and two-finger scroll/right-click/double-tap-drag gesture invariants.
 * 3. Sticky modifier key state machine (one-shot single-tap latch + double-tap/long-press lock).
 * 4. rAF-aligned, zero-jitter `MobilePointerMoveCoalescer` (coalescing bursts, micro-jitter drop,
 *    direct vs relay pacing, synchronous `flushNow()` before clicks).
 * 5. Quality / latency tier cycling (`流畅` -> `高清` -> `极致低延迟 60fps`).
 * 6. Interactive Light & Dark React render of `<MobileRemoteDirectSheet />`, upgraded
 *    `<MobilePortalFloatingQuickBar />` (`Esc`/`Tab`/`Cmd`/`Ctrl`/`Alt`/`←↑↓→`/`右键`/`中键`/`低延迟`/`专业直连`),
 *    and `<MobilePortalControlsBar />` (sensitivity + quality + direct-connect pill) with zero emojis
 *    and zero `P2P` user-facing wording.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test, { describe } from "node:test";
import type {
  HostRemoteDesktopInfo,
  RemoteDesktopLaunchPlan,
} from "@herdr-pocket/protocol";
import {
  collectText,
  createInteractiveReactHost,
  createVirtualJsxRuntimeSource,
  createVirtualReactHostSource,
  findNodes,
  installMobileTsxHooks,
} from "./_tsxRenderHelper.mjs";

const HOST_KEY = "__HP_MOBILE_B32_REMOTE_PRO_HOST__";
const host = createInteractiveReactHost();
(globalThis as Record<string, unknown>)[HOST_KEY] = host;

installMobileTsxHooks({
  namespace: "hp-mobile-b32-remote-pro",
  stubs: {
    react: createVirtualReactHostSource(HOST_KEY),
    "react/jsx-runtime": createVirtualJsxRuntimeSource(),
    "react-native": `
      import { createElement } from "react";
      const makeHost = (tag) => function Host(props) { return createElement(tag, props, props?.children); };
      export const View = makeHost("View");
      export const Pressable = makeHost("Pressable");
      export const TextInput = makeHost("TextInput");
      export const ScrollView = makeHost("ScrollView");
    `,
    "react-native-paper": `
      import { createElement } from "react";
      export function Text(props) { return createElement("Text", props, props?.children); }
    `,
    "react-native-reanimated": `export const Easing = { bezier: () => (t) => t };`,
    "expo-system-ui": `throw new Error("Remote control components must NEVER import expo-system-ui");`,
  },
});

const {
  REMOTE_DESKTOP_QUERY_SCHEMES,
  buildAllRemoteDesktopLaunchPlans,
  buildRemoteDesktopLaunchPlan,
  formatHostPortAuthority,
  selectPreferredRemoteHostAddress,
} = await import("@herdr-pocket/protocol");
const { makePalette } = await import("../src/theme/tokens.ts");
const {
  clampMobileTrackpadSensitivity,
  stepMobileTrackpadCursor,
} = await import("../src/lib/portalCursorMath.ts");
const {
  INITIAL_STICKY_MODIFIERS,
  MOBILE_REMOTE_QUALITY_TIERS,
  MobilePointerMoveCoalescer,
  POINTER_JITTER_EPSILON_NORM,
  POINTER_RAF_MIN_INTERVAL_DIRECT_MS,
  POINTER_RAF_MIN_INTERVAL_RELAY_MS,
  STICKY_MODIFIER_DOUBLE_TAP_MS,
  consumeOneShotStickyModifiers,
  cycleTrackpadSensitivity,
  formatTrackpadSensitivityShort,
  getActiveStickyModifiers,
  getStickyModifierStatus,
  nextMobileQuickQualityTier,
  resolveMobileRemoteDesktopPlans,
  tapStickyModifier,
  toggleLockStickyModifier,
} = await import("../src/lib/mobileRemoteProControls.ts");
const { MobileRemoteDirectSheet } = await import("../src/components/MobileRemoteDirectSheet.tsx");
const { MobilePortalFloatingQuickBar } = await import("../src/components/MobilePortalFloatingQuickBar.tsx");
const { MobilePortalControlsBar } = await import("../src/components/MobilePortalControlsBar.tsx");

const SAMPLE_HOST_INFO: HostRemoteDesktopInfo = {
  platform: "darwin",
  addresses: [
    { address: "127.0.0.1", kind: "lan", iface: "lo0" },
    { address: "192.168.10.22", kind: "lan", iface: "en0" },
    { address: "100.88.4.19", kind: "netbird", iface: "wt0" },
    { address: "100.64.9.8", kind: "vpn", iface: "utun4" },
  ],
  preferredAddress: "192.168.10.22",
  vpnAddress: "100.88.4.19",
  services: [
    {
      id: "vnc",
      name: "macOS 屏幕共享",
      license: "系统原生",
      installed: true,
      running: false,
      port: 5900,
      enableCommand: 'open "x-apple.systempreferences:com.apple.Sharing-Settings.extension"',
    },
    {
      id: "sunshine",
      name: "Sunshine",
      license: "GPL-3.0",
      installed: true,
      running: true,
      port: 47984,
      activePorts: [47984, 47989, 47990],
      webUiPort: 47990,
      installCommand: "brew install LizardByte/homebrew/sunshine",
    },
    {
      id: "rustdesk",
      name: "RustDesk",
      license: "AGPL-3.0",
      installed: true,
      running: true,
      port: 21118,
      activePorts: [21118],
      peerId: "555123789",
      installCommand: "brew install --cask rustdesk",
    },
    {
      id: "rdp",
      name: "Windows 远程桌面",
      license: "系统原生",
      installed: false,
      running: false,
      port: 3389,
    },
  ],
  probedAt: 1_700_000_000_000,
};

describe("B32 Mobile Remote Control Pro & External Remote Desktop Direct-Connect", () => {
  test("1. URL construction, LAN/NetBird address ranking, IPv6 authority bracketing & app.json scheme compliance", () => {
    // Rejects loopback, prefers LAN under lan_first and NetBird under vpn_first
    const lanPick = selectPreferredRemoteHostAddress(SAMPLE_HOST_INFO, "lan_first");
    assert.deepEqual(lanPick, { address: "192.168.10.22", kind: "lan", iface: "en0" });
    const vpnPick = selectPreferredRemoteHostAddress(SAMPLE_HOST_INFO, "vpn_first");
    assert.deepEqual(vpnPick, { address: "100.88.4.19", kind: "netbird", iface: "wt0" });

    assert.equal(formatHostPortAuthority("192.168.10.22", 5900), "192.168.10.22:5900");
    assert.equal(formatHostPortAuthority("2001:db8::42", 5900), "[2001:db8::42]:5900");

    // Ranked plans put running services first (Sunshine -> RustDesk), then installed (VNC), then absent (RDP)
    const plansLan = buildAllRemoteDesktopLaunchPlans(SAMPLE_HOST_INFO, { strategy: "lan_first" });
    assert.deepEqual(
      plansLan.map((p) => p.id),
      ["sunshine", "rustdesk", "vnc", "rdp"],
    );

    const sunshine = plansLan[0]!;
    assert.equal(sunshine.launchUrl, "moonlight://");
    assert.equal(sunshine.copyTarget, "192.168.10.22");
    assert.equal(sunshine.pairingUrl, "https://192.168.10.22:47990");
    assert.equal(sunshine.readyToLaunch, true);

    const rustdesk = plansLan[1]!;
    assert.equal(rustdesk.launchUrl, "rustdesk://555123789");
    assert.equal(rustdesk.directLaunchUrl, "rustdesk://192.168.10.22:21118");
    assert.equal(rustdesk.copyTarget, "555123789");

    // Under vpn_first, Sunshine pairing URL & VNC/RDP target NetBird IP automatically
    const plansVpn = buildAllRemoteDesktopLaunchPlans(SAMPLE_HOST_INFO, { strategy: "vpn_first" });
    assert.equal(plansVpn[0]!.pairingUrl, "https://100.88.4.19:47990");
    const vncVpn = plansVpn.find((p) => p.id === "vnc")!;
    assert.equal(vncVpn.launchUrl, "vnc://100.88.4.19:5900");

    const rdpPlan = buildRemoteDesktopLaunchPlan(
      { id: "rdp", name: "Windows 远程桌面", license: "系统原生", installed: true, running: true, port: 3389 },
      SAMPLE_HOST_INFO,
      { strategy: "vpn_first" },
    );
    assert.equal(rdpPlan.launchUrl, "rdp://full%20address=s:100.88.4.19%3A3389");
    assert.equal(rdpPlan.readyToLaunch, true);

    // Fallback synthesis for legacy hostd builds without remoteDesktop payload
    const fallback = resolveMobileRemoteDesktopPlans({
      remoteDesktop: null,
      hostPlatform: "win32",
      fallbackAddress: "198.51.100.10",
    });
    assert.equal(fallback.isFallback, true);
    assert.ok(fallback.plans.some((p) => p.id === "sunshine" && /winget/.test(p.installCommand ?? "")));
    assert.ok(fallback.plans.some((p) => p.id === "rdp" && p.port === 3389));

    // Verify apps/mobile/app.json declares LSApplicationQueriesSchemes cleanly alongside itms-beta
    const appJson = JSON.parse(readFileSync(new URL("../app.json", import.meta.url), "utf8")) as {
      expo?: { ios?: { infoPlist?: { LSApplicationQueriesSchemes?: string[] } } };
    };
    const schemes = appJson.expo?.ios?.infoPlist?.LSApplicationQueriesSchemes ?? [];
    assert.ok(schemes.includes("itms-beta"), "LSApplicationQueriesSchemes must stay conflict-free with itms-beta");
    for (const s of REMOTE_DESKTOP_QUERY_SCHEMES) {
      assert.ok(schemes.includes(s), `LSApplicationQueriesSchemes must declare "${s}"`);
    }
  });

  test("2. Adjustable trackpad sensitivity scales pointer displacement monotonically and clamps strictly to [0, 1]", () => {
    assert.equal(clampMobileTrackpadSensitivity(0.1), 0.4);
    assert.equal(clampMobileTrackpadSensitivity(9.9), 2.5);
    assert.equal(clampMobileTrackpadSensitivity(Number.NaN), 1.0);
    assert.equal(formatTrackpadSensitivityShort(1.0), "1.0x");
    assert.equal(formatTrackpadSensitivityShort(0.65), "0.65x");

    // Sensitivity preset cycling loops cleanly: 0.65 -> 1.0 -> 1.4 -> 1.85 -> 0.65
    let s = 0.65;
    const seq = [s];
    for (let i = 0; i < 4; i += 1) {
      s = cycleTrackpadSensitivity(s);
      seq.push(s);
    }
    assert.deepEqual(seq, [0.65, 1.0, 1.4, 1.85, 0.65]);

    const dLow = stepMobileTrackpadCursor({ nx: 0.5, ny: 0.5 }, 12, -8, 360, 240, 1, 16, 0.65);
    const dStd = stepMobileTrackpadCursor({ nx: 0.5, ny: 0.5 }, 12, -8, 360, 240, 1, 16, 1.0);
    const dHigh = stepMobileTrackpadCursor({ nx: 0.5, ny: 0.5 }, 12, -8, 360, 240, 1, 16, 1.85);
    assert.ok(dLow.nx > 0.5 && dLow.nx < dStd.nx && dStd.nx < dHigh.nx);
    assert.ok(dLow.ny < 0.5 && dLow.ny > dStd.ny && dStd.ny > dHigh.ny);
    assert.deepEqual(stepMobileTrackpadCursor({ nx: 0.99, ny: 0.01 }, 200, -200, 360, 240, 1, 16, 2.5), {
      nx: 1,
      ny: 0,
    });
  });

  test("3. Sticky modifier state machine supports single-tap one-shot latch and double-tap/long-press locked hold", () => {
    let st = INITIAL_STICKY_MODIFIERS;
    // Single tap -> one-shot latched
    st = tapStickyModifier(st, "meta", 1_000);
    assert.equal(getStickyModifierStatus(st, "meta"), "latched");
    assert.deepEqual(getActiveStickyModifiers(st), ["meta"]);

    // One-shot clears after sending a key
    const afterKey = consumeOneShotStickyModifiers(st);
    assert.equal(getStickyModifierStatus(afterKey, "meta"), "off");
    assert.deepEqual(getActiveStickyModifiers(afterKey), []);

    // Double tap within 320ms promotes to locked hold (survives multiple keystrokes)
    st = tapStickyModifier(st, "meta", 1_000 + STICKY_MODIFIER_DOUBLE_TAP_MS - 40);
    assert.equal(getStickyModifierStatus(st, "meta"), "locked");
    st = tapStickyModifier(st, "ctrl", 1_400); // ctrl is one-shot while meta is locked
    assert.deepEqual(getActiveStickyModifiers(st), ["meta", "ctrl"]);

    st = consumeOneShotStickyModifiers(st);
    assert.deepEqual(getActiveStickyModifiers(st), ["meta"], "locked modifier must persist while one-shot clears");

    // Tap locked modifier -> releases it cleanly
    st = tapStickyModifier(st, "meta", 2_000);
    assert.equal(getStickyModifierStatus(st, "meta"), "off");

    // Long-press toggle locks directly and unlocks cleanly
    st = toggleLockStickyModifier(st, "alt");
    assert.equal(getStickyModifierStatus(st, "alt"), "locked");
    st = toggleLockStickyModifier(st, "alt");
    assert.equal(getStickyModifierStatus(st, "alt"), "off");
  });

  test("4. MobilePointerMoveCoalescer merges rAF bursts, filters sub-pixel jitter, paces direct vs relay, and flushes synchronously before clicks", () => {
    let clock = 10_000;
    let directMode = true;
    const dispatched: Array<{ action: "move" | "drag"; nx: number; ny: number }> = [];
    const rafQueue: Array<() => void> = [];
    const timers: Array<{ at: number; cb: () => void; cancelled: boolean }> = [];

    const coalescer = new MobilePointerMoveCoalescer({
      dispatch: (sample) => { dispatched.push(sample); },
      isDirect: () => directMode,
      now: () => clock,
      requestFrame: (cb) => { rafQueue.push(cb); return rafQueue.length; },
      cancelFrame: () => {},
      setTimer: (cb, ms) => {
        const entry = { at: clock + ms, cb, cancelled: false };
        timers.push(entry);
        return entry as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimer: (id) => {
        (id as unknown as { cancelled: boolean }).cancelled = true;
      },
    });

    // Burst of 10 rapid moves within 1 animation frame -> coalesced to 1 dispatch at latest coordinate
    for (let i = 1; i <= 10; i += 1) {
      coalescer.enqueue({ action: "move", nx: 0.1 + i * 0.05, ny: 0.2 + i * 0.02 });
    }
    assert.equal(dispatched.length, 0, "move should wait for rAF frame alignment");
    assert.equal(rafQueue.length, 1);
    rafQueue.shift()!();
    assert.equal(dispatched.length, 1);
    assert.deepEqual(dispatched[0], { action: "move", nx: 0.6, ny: 0.4 });
    assert.equal(coalescer.stats.coalesced, 9);

    // Sub-pixel jitter smaller than POINTER_JITTER_EPSILON_NORM is dropped cleanly
    clock += POINTER_RAF_MIN_INTERVAL_DIRECT_MS + 5;
    const kept = coalescer.enqueue({
      action: "move",
      nx: 0.6 + POINTER_JITTER_EPSILON_NORM * 0.2,
      ny: 0.4,
    });
    assert.equal(kept, false);
    assert.equal(coalescer.stats.jitterDropped, 1);

    // Relay pacing enforces POINTER_RAF_MIN_INTERVAL_RELAY_MS deferral from lastDispatchedAt (10_000)
    directMode = false;
    clock += 2; // total elapsed since dispatch at 10_000 is 19ms < 24ms relay floor
    coalescer.enqueue({ action: "move", nx: 0.72, ny: 0.55 });
    assert.equal(dispatched.length, 1);
    assert.ok(timers.length >= 1);
    assert.equal(timers[timers.length - 1]!.at, 10_000 + POINTER_RAF_MIN_INTERVAL_RELAY_MS);

    // flushNow() synchronously flushes latest position before a discrete click
    assert.equal(coalescer.flushNow(), true);
    assert.equal(dispatched.length, 2);
    assert.deepEqual(dispatched[1], { action: "move", nx: 0.72, ny: 0.55 });
  });

  test("5. Quality tier cycling switches cleanly through 流畅 -> 高清 -> 极致低延迟 (60fps)", () => {
    const t1 = nextMobileQuickQualityTier("smooth");
    assert.equal(t1.id, "hd");
    const t2 = nextMobileQuickQualityTier(t1.id);
    assert.equal(t2.id, "low_latency");
    assert.equal(t2.fps, 60);
    const t3 = nextMobileQuickQualityTier(t2.id);
    assert.equal(t3.id, "smooth");
    assert.equal(MOBILE_REMOTE_QUALITY_TIERS.length, 4);
  });

  test("6. Interactive Light & Dark React render of MobileRemoteDirectSheet, upgraded MobilePortalFloatingQuickBar & MobilePortalControlsBar", () => {
    for (const dark of [false, true]) {
      const palette = makePalette(dark);
      let strategy: "lan_first" | "vpn_first" = "lan_first";
      const launched: RemoteDesktopLaunchPlan[] = [];
      const copied: Array<{ val: string; label: string }> = [];
      const pairingOpened: string[] = [];
      let refreshed = 0;
      let returned = 0;

      const plans = buildAllRemoteDesktopLaunchPlans(SAMPLE_HOST_INFO, { strategy });
      const sheetTree = host.render(MobileRemoteDirectSheet, {
        palette,
        hostName: "Workstation",
        info: SAMPLE_HOST_INFO,
        plans,
        strategy,
        onSelectStrategy: (s: "lan_first" | "vpn_first") => { strategy = s; },
        onRefreshProbe: () => { refreshed += 1; },
        onLaunchPlan: (pl: RemoteDesktopLaunchPlan) => { launched.push(pl); },
        onOpenPairingUrl: (url: string) => { pairingOpened.push(url); },
        onCopyText: (val: string, label: string) => { copied.push({ val, label }); },
        onReturnToBuiltin: () => { returned += 1; },
      });

      const sheetText = collectText(sheetTree);
      assert.equal(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(sheetText), false, "direct sheet must have 0 emojis");
      assert.doesNotMatch(sheetText, /\bP2P\b/, "direct sheet must not expose raw P2P copy");
      for (const expected of [
        "192.168.10.22",
        "Sunshine · Moonlight",
        "RustDesk · RustDesk",
        "macOS 屏幕共享",
        "一键唤起 Moonlight",
        "打开 PIN 配对页",
        "一键唤起 RustDesk",
        "复制开启命令",
        "返回内置远控",
      ]) {
        assert.ok(sheetText.includes(expected), `expected "${expected}" in direct sheet (${dark ? "dark" : "light"})`);
      }

      const press = (tree: ReturnType<typeof host.render>, label: string) => {
        const hit = findNodes(tree, (n) => n.props?.accessibilityLabel === label && typeof n.props?.onPress === "function")[0];
        assert.ok(hit && typeof hit.props?.onPress === "function", `missing button accessibilityLabel="${label}"`);
        (hit.props.onPress as () => void)();
      };

      press(sheetTree, "优先 NetBird 或虚拟组网地址");
      press(sheetTree, "一键唤起 Moonlight");
      press(sheetTree, "打开 Sunshine 配对页");
      press(sheetTree, "复制优选地址");
      press(sheetTree, "重新检测本机远程桌面服务");
      press(sheetTree, "返回内置远程操控");

      assert.equal(strategy, "vpn_first");
      assert.equal(launched[0]?.id, "sunshine");
      assert.equal(pairingOpened[0], "https://192.168.10.22:47990");
      assert.equal(copied[0]?.val, "192.168.10.22");
      assert.equal(refreshed, 1);
      assert.equal(returned, 1);

      // Upgraded floating quick bar: arrows, right/middle click, Ctrl+Cmd+Alt locked, quality cycle, direct connect
      const keysSent: string[] = [];
      const mouseClicks: Array<"right" | "middle"> = [];
      let qualityCycled = 0;
      let directOpened = 0;
      const barTree = host.render(MobilePortalFloatingQuickBar, {
        palette,
        collapsed: false,
        onToggleCollapsed: () => {},
        readOnlySpace: false,
        cuInteractive: true,
        controlMode: "trackpad" as const,
        onToggleControlMode: () => {},
        isRemoteMac: true,
        latchedMods: ["ctrl"],
        lockedMods: ["meta"],
        onToggleMod: () => {},
        onSendQuickKey: (key: string) => { keysSent.push(key); },
        onMouseClick: (btn: "right" | "middle") => { mouseClicks.push(btn); },
        keyboardOpen: false,
        onToggleKeyboard: () => {},
        zoomScale: 1.0,
        onResetZoom: () => {},
        rotatedLandscape: false,
        onToggleRotate: () => {},
        qualityTierLabel: "低延迟",
        onCycleQualityTier: () => { qualityCycled += 1; },
        onOpenRemoteDirect: () => { directOpened += 1; },
      });

      const barText = collectText(barTree);
      assert.equal(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(barText), false);
      for (const expected of ["Esc", "Tab", "Cmd·锁", "Ctrl", "Alt", "←", "↑", "↓", "→", "右键", "中键", "低延迟", "专业直连"]) {
        assert.ok(barText.includes(expected), `expected "${expected}" in floating bar`);
      }
      press(barTree, "方向键上");
      press(barTree, "方向键右");
      press(barTree, "鼠标右键");
      press(barTree, "鼠标中键");
      press(barTree, "切换画质档位 低延迟");
      press(barTree, "打开专业远程直连");
      assert.deepEqual(keysSent, ["ArrowUp", "ArrowRight"]);
      assert.deepEqual(mouseClicks, ["right", "middle"]);
      assert.equal(qualityCycled, 1);
      assert.equal(directOpened, 1);

      // Controls bar exposes trackpad sensitivity & ready direct-connect badge
      let sensCycled = 0;
      const ctrlTree = host.render(MobilePortalControlsBar, {
        palette,
        insideFullscreen: false,
        readOnlySpace: false,
        cuInteractive: true,
        keyboardOpen: false,
        textInput: "",
        onChangeText: () => {},
        onSendText: () => {},
        onSendQuickKey: () => {},
        zoomMode: "fit" as const,
        onSelectZoomMode: () => {},
        hideRemoteCursor: false,
        onToggleHideRemoteCursor: () => {},
        sharpHoldActive: false,
        onToggleSharpHold: () => {},
        routePreference: "auto" as const,
        onSelectRoutePreference: () => {},
        controlMode: "trackpad" as const,
        onToggleControlMode: () => {},
        trackpadSensitivityLabel: "1.4x",
        onCycleTrackpadSensitivity: () => { sensCycled += 1; },
        qualityTierLabel: "流畅",
        onCycleQualityTier: () => {},
        onOpenRemoteDirect: () => {},
        remoteDirectReadyCount: 2,
      });
      const ctrlText = collectText(ctrlTree);
      assert.ok(ctrlText.includes("灵敏度 1.4x"));
      assert.ok(ctrlText.includes("画质 · 流畅"));
      assert.ok(ctrlText.includes("专业直连 · 2"));
      press(ctrlTree, "调节触控板灵敏度 1.4x");
      assert.equal(sensCycled, 1);
    }
  });
});
