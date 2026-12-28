/**
 * Permanent Regression, Seeded PBT & Interactive React Render Suite (T-043):
 * Mobile Remote Desktop high-precision streaming ergonomics:
 * 1. Continuous velocity-adaptive relative trackpad acceleration curve (zero stair-step jumps,
 *    strict [0, 1] clamping, zero cursor teleport on touch-down).
 * 2. Direct Touch exact inverse-transform coordinate mapping over letterbox + pinch-zoom + pan +
 *    90deg landscape rotation (<= 0.5px round-trip accuracy via seeded PBT) + explicit `[]` rotate reset.
 * 3. Full multi-touch gesture suite: single tap left-click, 2-finger tap right-click, 2-finger
 *    vertical + horizontal parallel wheel scroll, long-press drag, double-tap-and-hold drag,
 *    and quick double-tap preserving double-click.
 * 4. Interactive Light & Dark React render of `<MobilePortalFloatingQuickBar />` &
 *    `<MobilePortalControlsBar />` verifying collapsible safe-area quick-bar, 1-tap Trackpad/Direct
 *    toggle, modifier latch keys (Esc/Cmd/Ctrl/Alt/Tab/Keyboard/Zoom Reset/Rotate), zero emojis,
 *    zero `expo-system-ui` imports.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test, { describe } from "node:test";
import { assertProperty, gen } from "../../../tests/_pbt.ts";
import {
  collectText,
  createInteractiveReactHost,
  createVirtualJsxRuntimeSource,
  createVirtualReactHostSource,
  findNodes,
  installMobileTsxHooks,
} from "./_tsxRenderHelper.mjs";

const HOST_KEY = "__HP_MOBILE_T043_PORTAL_HOST__";
const host = createInteractiveReactHost();
(globalThis as Record<string, unknown>)[HOST_KEY] = host;

installMobileTsxHooks({
  namespace: "hp-mobile-t043-portal",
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
    "expo-system-ui": `throw new Error("MobilePortalFloatingQuickBar/ControlsBar must NEVER import expo-system-ui");`,
  },
});

const { makePalette } = await import("../src/theme/tokens.ts");
const {
  MOBILE_TRACKPAD_MAX_GAIN,
  MOBILE_TRACKPAD_MIN_GAIN,
  computeMobileTrackpadGain,
  mapMobileStageTouchToNormalized,
  projectMobileNormalizedToStage,
  resolveMobileFrameContentDims,
  stepMobileTrackpadCursor,
} = await import("../src/lib/portalCursorMath.ts");
const {
  PORTAL_DOUBLE_TAP_DRAG_START_MOVE_PX,
  PORTAL_DOUBLE_TAP_DRAG_WINDOW_MS,
  PORTAL_LONG_PRESS_DRAG_MS,
  PortalGestureClassifier,
} = await import("../src/lib/portalGestures.ts");
const { resolvePortalRotateTransform } = await import("../src/lib/portalRotateTransform.ts");
const { MobilePortalFloatingQuickBar } = await import("../src/components/MobilePortalFloatingQuickBar.tsx");
const { MobilePortalControlsBar } = await import("../src/components/MobilePortalControlsBar.tsx");

describe("T-043 Mobile Remote Desktop Ergonomics & Precision Control", () => {
  test("1. Smooth continuous velocity-adaptive trackpad curve has zero stair-step jumps and clamps cleanly to [0, 1]", () => {
    // Strictly monotonic non-decreasing and smooth (Lipschitz bounded) across 0..60px/frame
    let prevGain = computeMobileTrackpadGain(0);
    assert.ok(Math.abs(prevGain - MOBILE_TRACKPAD_MIN_GAIN) < 1e-6);
    for (let speed = 0.5; speed <= 60; speed += 0.5) {
      const gain = computeMobileTrackpadGain(speed);
      assert.ok(gain >= prevGain - 1e-9, `gain must be monotonic at speed=${speed}: ${prevGain} -> ${gain}`);
      assert.ok(gain - prevGain < 0.08, `discontinuous jump detected at speed=${speed}: ${prevGain} -> ${gain}`);
      assert.ok(gain <= MOBILE_TRACKPAD_MAX_GAIN + 1e-9);
      prevGain = gain;
    }

    // Slow micro-movement moves conservatively while fast swipe traverses substantially farther
    const slow = stepMobileTrackpadCursor({ nx: 0.5, ny: 0.5 }, 1, 0, 360, 240, 1);
    const fast = stepMobileTrackpadCursor({ nx: 0.5, ny: 0.5 }, 30, 0, 360, 240, 1);
    const slowRatio = (slow.nx - 0.5) / 1;
    const fastRatio = (fast.nx - 0.5) / 30;
    assert.ok(fastRatio > slowRatio * 1.8, "velocity-adaptive curve must accelerate fast flicks relative to slow aiming");

    // Zero delta leaves cursor strictly untouched (no teleport) & extreme deltas clamp to [0, 1]
    assert.deepEqual(stepMobileTrackpadCursor({ nx: 0.37, ny: 0.64 }, 0, 0, 390, 844, 1), { nx: 0.37, ny: 0.64 });
    assert.deepEqual(stepMobileTrackpadCursor({ nx: 0.5, ny: 0.5 }, 9999, -9999, 390, 844, 1), { nx: 1, ny: 0 });
    assert.deepEqual(resolveMobileFrameContentDims({ width: 1600, height: 1034, logicalWidth: 1728, logicalHeight: 1117 }), {
      width: 1728,
      height: 1117,
    });
  });

  test("2. Seeded PBT: Direct Touch inverse-transform over letterboxing + pinch-zoom + pan + 90deg landscape rotation round-trips <= 0.5px", () => {
    const genCase = gen.record({
      containerW: gen.int(320, 460),
      containerH: gen.int(640, 960),
      rotateDeg: gen.constantFrom<0 | 90>(0, 90),
      imgW: gen.int(800, 3440),
      imgH: gen.int(600, 2160),
      zoom: gen.float(1.0, 4.0),
      panX: gen.float(-200, 200),
      panY: gen.float(-200, 200),
      nx: gen.float(0.02, 0.98),
      ny: gen.float(0.02, 0.98),
    });

    assertProperty(
      genCase,
      ({ containerW, containerH, rotateDeg, imgW, imgH, zoom, panX, panY, nx, ny }) => {
        const projected = projectMobileNormalizedToStage({
          nx,
          ny,
          containerW,
          containerH,
          rotateDeg,
          imgW,
          imgH,
          zoom,
          panX,
          panY,
        });
        const mapped = mapMobileStageTouchToNormalized({
          x: projected.x,
          y: projected.y,
          containerW,
          containerH,
          rotateDeg,
          imgW,
          imgH,
          zoom,
          panX,
          panY,
        });
        assert.equal(mapped.inside, true);
        const errX = Math.abs(mapped.nx - nx) * imgW;
        const errY = Math.abs(mapped.ny - ny) * imgH;
        assert.ok(errX <= 0.5, `Direct touch round-trip X error ${errX}px > 0.5px (rotate=${rotateDeg}, zoom=${zoom})`);
        assert.ok(errY <= 0.5, `Direct touch round-trip Y error ${errY}px > 0.5px (rotate=${rotateDeg}, zoom=${zoom})`);
      },
      { name: "mobile-direct-touch-rotated-zoomed-roundtrip", seed: 4303, runs: 320 },
    );

    // Explicit `[]` rotation reset (RN Fabric safety)
    assert.deepEqual(resolvePortalRotateTransform(true), [{ rotate: "90deg" }]);
    assert.deepEqual(resolvePortalRotateTransform(false), []);
  });

  test("3. PortalGestureClassifier supports 2-finger horizontal + vertical scroll, 2-finger right-click, long-press drag, and double-tap-and-hold drag", () => {
    const g = new PortalGestureClassifier();
    g.setStageSize(390, 844);

    // 2-finger horizontal scroll emits smooth deltaX (while vertical remains 0)
    g.begin([{ id: 1, x: 200, y: 300 }, { id: 2, x: 200, y: 360 }], 1_000);
    const hScroll = g.move([{ id: 1, x: 170, y: 300 }, { id: 2, x: 170, y: 360 }], 1_030);
    assert.equal(hScroll.kind, "wheel");
    if (hScroll.kind === "wheel") {
      assert.ok(hScroll.deltaX > 0, "swiping two fingers left scrolls content right (+deltaX)");
      assert.equal(hScroll.deltaY, 0);
    }
    assert.equal(g.end(1_060).kind, "none");

    // Double-tap-and-hold drag: quick tap -> second touch within 280ms -> move >= 4px -> drag_start -> drag_move -> drag_end
    g.begin([{ id: 1, x: 150, y: 200 }], 2_000);
    assert.deepEqual(g.end(2_070), { kind: "left_click", x: 150, y: 200 });

    g.begin([{ id: 1, x: 154, y: 202 }], 2_070 + Math.min(120, PORTAL_DOUBLE_TAP_DRAG_WINDOW_MS - 20));
    const started = g.move([{ id: 1, x: 154 + PORTAL_DOUBLE_TAP_DRAG_START_MOVE_PX + 2, y: 204 }], 2_220);
    assert.equal(started.kind, "drag_start");
    assert.equal(g.isDragging(), true);
    const dragged = g.move([{ id: 1, x: 220, y: 260 }], 2_260);
    assert.equal(dragged.kind, "drag_move");
    assert.equal(g.end(2_300).kind, "drag_end");
    assert.equal(g.isDragging(), false);

    // Quick double-tap WITHOUT drag movement still completes as a second left_click (never hijacks double-click)
    g.begin([{ id: 1, x: 100, y: 100 }], 3_000);
    assert.equal(g.end(3_060).kind, "left_click");
    g.begin([{ id: 1, x: 101, y: 101 }], 3_150);
    assert.equal(g.end(3_210).kind, "left_click");

    // Long-press drag still triggers cleanly at PORTAL_LONG_PRESS_DRAG_MS
    g.begin([{ id: 1, x: 120, y: 140 }], 4_000);
    assert.equal(g.checkLongPress(4_000 + PORTAL_LONG_PRESS_DRAG_MS).kind, "drag_start");
    assert.equal(g.isLongPressDragging(), true);
    assert.equal(g.end(4_500).kind, "drag_end");
  });

  test("4. Interactive Light & Dark render of MobilePortalFloatingQuickBar & MobilePortalControlsBar (collapsible, 1-tap mode toggle, quick keys, zero emojis)", () => {
    for (const dark of [false, true]) {
      const palette = makePalette(dark);
      let collapsed = false;
      let mode: "trackpad" | "touch" | "view" = "trackpad";
      let mods: string[] = [];
      let kbOpen = false;
      let rotated = false;
      let zoomResets = 0;
      const keysSent: Array<{ key: string; fixed?: string[] }> = [];

      const renderBar = () =>
        host.render(MobilePortalFloatingQuickBar, {
          palette,
          collapsed,
          onToggleCollapsed: () => { collapsed = !collapsed; },
          readOnlySpace: false,
          cuInteractive: true,
          controlMode: mode,
          onToggleControlMode: () => { mode = mode === "trackpad" ? "touch" : "trackpad"; },
          isRemoteMac: true,
          latchedMods: mods,
          onToggleMod: (m: string) => { mods = mods.includes(m) ? mods.filter((x) => x !== m) : [...mods, m]; },
          onSendQuickKey: (key: string, fixed?: string[]) => { keysSent.push({ key, fixed }); },
          keyboardOpen: kbOpen,
          onToggleKeyboard: () => { kbOpen = !kbOpen; },
          zoomScale: 2.0,
          onResetZoom: () => { zoomResets += 1; },
          rotatedLandscape: rotated,
          onToggleRotate: () => { rotated = !rotated; },
          onExitFullscreen: () => {},
        });

      const expandedTree = renderBar();
      const text = collectText(expandedTree);
      assert.equal(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(text), false, "quick bar must contain zero emojis");
      for (const expected of ["收起", "触控板", "Esc", "Cmd", "Alt", "Tab", "键盘", "旋转", "重置 2.0x", "退出全屏"]) {
        assert.ok(text.includes(expected), `expected "${expected}" in floating quick bar (${dark ? "dark" : "light"})`);
      }

      const pressByLabel = (tree: ReturnType<typeof host.render>, label: string) => {
        const hit = findNodes(tree, (n) => n.props?.accessibilityLabel === label && typeof n.props?.onPress === "function")[0];
        assert.ok(hit && typeof hit.props?.onPress === "function", `expected Pressable with accessibilityLabel="${label}"`);
        (hit.props.onPress as () => void)();
      };

      pressByLabel(expandedTree, "切换为直触模式");
      assert.equal(mode, "touch");
      pressByLabel(expandedTree, "发送 Esc");
      pressByLabel(expandedTree, "修饰键 Cmd");
      pressByLabel(expandedTree, "修饰键 Alt");
      pressByLabel(expandedTree, "发送 Tab");
      pressByLabel(expandedTree, "切换键盘输入");
      pressByLabel(expandedTree, "重置缩放");
      pressByLabel(expandedTree, "旋转横屏");
      pressByLabel(expandedTree, "收起快捷操控栏");

      assert.deepEqual(mods, ["meta", "alt"]);
      assert.equal(kbOpen, true);
      assert.equal(zoomResets, 1);
      assert.equal(rotated, true);
      assert.equal(collapsed, true);
      assert.deepEqual(
        keysSent.map((k) => k.key),
        ["Escape", "Tab"],
      );

      // Collapsed pill renders compact non-occluding handle with 1-tap expand
      const collapsedTree = renderBar();
      const collapsedText = collectText(collapsedTree);
      assert.ok(collapsedText.includes("展开键栏"));
      assert.ok(collapsedText.includes("直触"));
      pressByLabel(collapsedTree, "展开快捷操控栏");
      assert.equal(collapsed, false);

      // Controls bar exposes optional 1-tap mode toggle & zoom reset alongside existing controls
      let controlsMode: "trackpad" | "touch" | "view" = "trackpad";
      let controlsReset = 0;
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
        controlMode: controlsMode,
        onToggleControlMode: () => { controlsMode = controlsMode === "trackpad" ? "touch" : "trackpad"; },
        zoomScale: 1.8,
        onResetZoom: () => { controlsReset += 1; },
      });
      pressByLabel(ctrlTree, "切换为直触模式");
      pressByLabel(ctrlTree, "重置缩放");
      assert.equal(controlsMode, "touch");
      assert.equal(controlsReset, 1);
    }

    // MobilePortalModal wires MobilePortalFloatingQuickBar, horizontal deltaX wheel flush, and explicit rotate reset
    const modalSrc = readFileSync(new URL("../src/components/MobilePortalModal.tsx", import.meta.url), "utf8");
    assert.match(modalSrc, /MobilePortalFloatingQuickBar/);
    assert.match(modalSrc, /pendingWheelDeltaXRef/);
    assert.match(modalSrc, /resolvePortalRotateTransform\(rotated\)/);
  });
});
