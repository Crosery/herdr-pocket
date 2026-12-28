import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test, { describe } from "node:test";
import type { HostPortalCapabilities, PortalItem } from "@herdr-pocket/protocol";

const nodeModule = "node:module";
const { registerHooks } = await import(nodeModule);
registerHooks({
  resolve(id: string, ctx: { parentURL?: string }, next: (id: string, ctx: object) => { url: string }) {
    if (id.startsWith("./") && ctx.parentURL?.includes("/mobile/src/lib/") && !id.endsWith(".ts")) {
      return next(`${id}.ts`, ctx);
    }
    return next(id, ctx);
  },
});

const {
  buildMobileKeyOrTextInput,
  mergeMobilePortalItemPatch,
  reconcileMobilePortalSelection,
  resolveMobilePortalBannerState,
  resolveMobilePortalControlState,
} = await import("../src/lib/portalCapabilities.ts");
const { PortalGestureClassifier } = await import("../src/lib/portalGestures.ts");
const {
  MOBILE_WINDOW_MOVE_CONSENT_UNSUPPORTED_NOTICE,
  dispatchMobileSetWindowMoveConsent,
} = await import("../src/lib/mobileOpenCuUiHelper.ts");
const {
  computeMobileAiCursorProjection,
  mapMobileContainedTap,
  projectMobileNormalizedPoint,
  stepMobileTrackpadCursor,
} = await import("../src/lib/portalCursorMath.ts");

function makeItem(overrides: Partial<PortalItem> & { id: string }): PortalItem {
  return {
    hostId: "host-mac",
    kind: "window",
    title: overrides.id,
    canInteract: true,
    createdAt: 1_000,
    updatedAt: 1_000,
    ...overrides,
  };
}

describe("T-014 Mobile: Remote control selection, monotonic merge, gestures, Android OpenCU & cursor overlay", () => {
  test("reconcileMobilePortalSelection prevents initialItem lock-in and preserves async pendingOpenedId", () => {
    const items = [{ id: "p-a" }, { id: "p-b" }];
    // Initial open applies initialItem "p-a" once
    const s1 = reconcileMobilePortalSelection({
      items,
      selectedId: null,
      initialItemId: "p-a",
      appliedInitialId: null,
      pendingOpenedId: null,
    });
    assert.equal(s1.nextSelectedId, "p-a");
    assert.equal(s1.nextAppliedInitialId, "p-a");

    // User switches to "p-b" while prop `initialItem` is still "p-a" -> MUST stay on "p-b"!
    const s2 = reconcileMobilePortalSelection({
      items,
      selectedId: "p-b",
      initialItemId: "p-a",
      appliedInitialId: s1.nextAppliedInitialId,
      pendingOpenedId: null,
    });
    assert.equal(s2.nextSelectedId, "p-b");

    // User opens brand new "p-c" before propItems catches up -> MUST hold "p-c"
    const s3 = reconcileMobilePortalSelection({
      items,
      selectedId: "p-c",
      initialItemId: "p-a",
      appliedInitialId: s1.nextAppliedInitialId,
      pendingOpenedId: "p-c",
    });
    assert.equal(s3.nextSelectedId, "p-c");
    assert.equal(s3.nextPendingOpenedId, "p-c");

    // Once propItems includes "p-c", clears pendingOpenedId cleanly
    const s4 = reconcileMobilePortalSelection({
      items: [...items, { id: "p-c" }],
      selectedId: "p-c",
      initialItemId: "p-a",
      appliedInitialId: s1.nextAppliedInitialId,
      pendingOpenedId: "p-c",
    });
    assert.equal(s4.nextSelectedId, "p-c");
    assert.equal(s4.nextPendingOpenedId, null);
  });

  test("mergeMobilePortalItemPatch rejects stale portal.frame patches that would rewind optimistic takeover or controlEpoch", () => {
    const optimisticTaken = makeItem({
      id: "ptl-cu-1",
      controlEpoch: 3,
      updatedAt: 5_000,
      computerUse: {
        sessionId: "cu-1",
        platform: "macos",
        mode: "background",
        ownership: "user",
        upstreamVersion: "0.9.5",
        upstreamRepoUrl: "https://github.com/Daily-AC/opencu",
      },
    });
    const staleFramePatch = makeItem({
      id: "ptl-cu-1",
      controlEpoch: 2,
      updatedAt: 4_500,
      computerUse: {
        sessionId: "cu-1",
        platform: "macos",
        mode: "background",
        ownership: "agentWorking",
        upstreamVersion: "0.9.5",
        upstreamRepoUrl: "https://github.com/Daily-AC/opencu",
      },
    });
    const merged = mergeMobilePortalItemPatch(optimisticTaken, staleFramePatch);
    assert.equal(merged?.computerUse?.ownership, "user");

    const newerPatch = makeItem({
      id: "ptl-cu-1",
      controlEpoch: 4,
      updatedAt: 6_000,
      computerUse: {
        sessionId: "cu-1",
        platform: "macos",
        mode: "background",
        ownership: "agentWorking",
        upstreamVersion: "0.9.5",
        upstreamRepoUrl: "https://github.com/Daily-AC/opencu",
      },
    });
    const mergedNewer = mergeMobilePortalItemPatch(optimisticTaken, newerPatch);
    assert.equal(mergedNewer?.computerUse?.ownership, "agentWorking");
  });

  test("Android OpenCU bypasses host OS missing-input / macOS Accessibility banners and latched modifiers apply to single-char input", () => {
    const headlessHostCaps: HostPortalCapabilities = {
      platform: "linux",
      sessionType: "headless",
      canListWindows: false,
      canCaptureWindow: false,
      canCaptureScreen: false,
      canInjectInput: false,
      hasCdpBrowser: false,
      notes: ["headless"],
    };
    assert.equal(resolveMobilePortalBannerState(headlessHostCaps, "window", "android").kind, "none");
    const ctrl = resolveMobilePortalControlState({
      caps: headlessHostCaps,
      activeKind: "window",
      computerUsePlatform: "android",
      preferredMode: "touch",
      readOnlySpace: false,
      cuOwnedByUser: true,
    });
    assert.equal(ctrl.canInteract, true);
    assert.equal(ctrl.effectiveMode, "touch");

    // Latched modifier + single character => key chord; multi-char => text
    assert.deepEqual(buildMobileKeyOrTextInput("c", ["meta"]), {
      type: "key",
      key: "c",
      action: "press",
      modifiers: ["meta"],
    });
    assert.deepEqual(buildMobileKeyOrTextInput("你好世界", ["meta"]), {
      type: "text",
      text: "你好世界",
    });
  });

  test("PortalGestureClassifier prioritizes vertical two-finger pan when zoomed in while preserving 1x vertical wheel scroll", () => {
    const g = new PortalGestureClassifier();
    g.setStageSize(390, 600);

    // At 1.0x zoom, parallel vertical drag emits wheel scroll
    g.begin([{ id: 1, x: 140, y: 300 }, { id: 2, x: 240, y: 300 }], 1_000);
    const scrollDec = g.move([{ id: 1, x: 140, y: 240 }, { id: 2, x: 240, y: 240 }], 1_040);
    assert.equal(scrollDec.kind, "wheel");
    g.end(1_060);

    // At 2.0x zoom, parallel vertical drag pans the zoomed viewport instead of locking out vertical pan
    g.setViewport({ zoom: 2.0, panX: 0, panY: 0 });
    g.begin([{ id: 1, x: 140, y: 300 }, { id: 2, x: 240, y: 300 }], 2_000);
    const panDec = g.move([{ id: 1, x: 140, y: 240 }, { id: 2, x: 240, y: 240 }], 2_040);
    assert.equal(panDec.kind, "viewport");
    assert.notEqual(panDec.viewport.panY, 0, "zoomed two-finger vertical drag must pan viewport vertically");
    g.end(2_060);
  });

  test("dispatchMobileSetWindowMoveConsent separates unsupported host errors from real transient/internal failures", async () => {
    const unsupported = await dispatchMobileSetWindowMoveConsent({
      hostId: "host-old",
      windowMoveConsentAlways: true,
      callRpc: async () => {
        throw Object.assign(new Error("unknown method"), { code: "unknown_method" });
      },
    });
    assert.equal(unsupported.ok, false);
    assert.equal(unsupported.supported, false);
    assert.equal(unsupported.notice, MOBILE_WINDOW_MOVE_CONSENT_UNSUPPORTED_NOTICE);

    const transient = await dispatchMobileSetWindowMoveConsent({
      hostId: "host-new",
      windowMoveConsentAlways: true,
      callRpc: async () => {
        throw Object.assign(new Error("窗口移入授权正在保存，请稍后刷新"), { code: "conflict" });
      },
    });
    assert.equal(transient.ok, false);
    assert.equal(transient.supported, true);
    assert.equal(transient.notice, "窗口移入授权正在保存，请稍后刷新");
  });

  test("portalCursorMath projects fromX/fromY trails, rejects out-of-letterbox taps, scales zoomed trackpad steps, and keeps ripples zoom-invariant", () => {
    // 16:9 image inside 390x600 portrait box -> drawW=390, drawH=219.375, drawY=190.3125
    const outsideTap = mapMobileContainedTap({
      locationX: 195,
      locationY: 40,
      boxW: 390,
      boxH: 600,
      imgW: 1600,
      imgH: 900,
    });
    assert.equal(outsideTap.inside, false, "tap in top letterbox bar must report inside=false");

    const insideTap = mapMobileContainedTap({
      locationX: 195,
      locationY: 300,
      boxW: 390,
      boxH: 600,
      imgW: 1600,
      imgH: 900,
    });
    assert.equal(insideTap.inside, true);
    assert.ok(Math.abs(insideTap.nx - 0.5) < 0.01);
    assert.ok(Math.abs(insideTap.ny - 0.5) < 0.01);

    // Trackpad sensitivity scales inversely with zoom
    const step1x = stepMobileTrackpadCursor({ nx: 0.5, ny: 0.5 }, 20, 0, 390, 220, 1);
    const step2x = stepMobileTrackpadCursor({ nx: 0.5, ny: 0.5 }, 20, 0, 390, 220, 2);
    assert.ok(step2x.nx - 0.5 < (step1x.nx - 0.5) * 0.6, "zoomed trackpad step must move finer in normalized coords");

    // Cursor projection includes fromX/fromY trajectory and re-projects cleanly under zoom+pan
    const proj = computeMobileAiCursorProjection({
      cursor: {
        x: 750,
        y: 500,
        fromX: 250,
        fromY: 500,
        viewportW: 1000,
        viewportH: 1000,
        op: "drag",
        label: "拖拽元素",
        at: Date.now(),
      },
      boxW: 400,
      boxH: 200,
      imgW: 400,
      imgH: 200,
      zoom: 2,
      panOffsetX: 20,
      panOffsetY: 0,
      classifyOp: () => "drag",
      sanitizeLabel: (s) => s ?? "",
    });
    assert.equal(proj.nx, 0.75);
    assert.equal(proj.fromX, 20);
    assert.equal(proj.x, 400);

    // Normalized ripple stays locked to content point when zoom/pan changes
    const rZoom1 = projectMobileNormalizedPoint({ nx: 0.25, ny: 0.5, boxW: 400, boxH: 200, imgW: 400, imgH: 200, zoom: 1, panOffsetX: 0, panOffsetY: 0 });
    const rZoom2 = projectMobileNormalizedPoint({ nx: 0.25, ny: 0.5, boxW: 400, boxH: 200, imgW: 400, imgH: 200, zoom: 2, panOffsetX: 40, panOffsetY: 0 });
    assert.equal(rZoom1.x, 100);
    assert.equal(rZoom2.x, 40);
  });

  test("MobilePortalControlsBar, MobileAiCursorOverlay, MobileOpenCuRuntimePanel & MobilePortalModal wire fullscreen CU controls, trails, offline clear & zero emojis/mint", () => {
    const controlsSrc = readFileSync(new URL("../src/components/MobilePortalControlsBar.tsx", import.meta.url), "utf8");
    assert.match(controlsSrc, /insideFullscreen && cuOwnership/);
    assert.match(controlsSrc, /继续执行/);
    assert.match(controlsSrc, /已人工急停，需重新发起/);
    assert.match(controlsSrc, /key: "Enter", label: "回车"/);
    assert.match(controlsSrc, /key: "ArrowUp"/);
    assert.match(controlsSrc, /key: "Back", label: "返回"/);

    const overlaySrc = readFileSync(new URL("../src/components/MobileAiCursorOverlay.tsx", import.meta.url), "utf8");
    assert.match(overlaySrc, /trailPath/);
    assert.match(overlaySrc, /rippleNorm/);
    assert.match(overlaySrc, /输入中/);
    assert.match(overlaySrc, /滚动中/);
    assert.match(overlaySrc, /拖拽中/);

    const panelSrc = readFileSync(new URL("../src/components/MobileOpenCuRuntimePanel.tsx", import.meta.url), "utf8");
    assert.match(panelSrc, /if \(hostIdOverride !== undefined\)/);
    assert.match(panelSrc, /setFetchedStatus\(null\)/);
    assert.doesNotMatch(panelSrc, /cu\.setEnabled[\s\S]{0,120}\.catch\(\(\) => undefined\)/, "cu.setEnabled errors must never be silently swallowed");

    const modalSrc = readFileSync(new URL("../src/components/MobilePortalModal.tsx", import.meta.url), "utf8");
    assert.match(modalSrc, /SafeKeyboardAvoidingView/);
    assert.match(modalSrc, /computeMobileZoomScale\(mode, logicalFrame, stageGeom\)/);
    assert.doesNotMatch(modalSrc, /\bp\.mint\b|\bmintContainer\b/);
    assert.equal(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(modalSrc), false);
  });
});
