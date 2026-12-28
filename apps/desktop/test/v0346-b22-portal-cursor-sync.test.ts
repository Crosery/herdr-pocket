/**
 * Permanent Regression & Seeded PBT Suite (T-043):
 * Desktop Remote Desktop 1:1 cursor synchronization across letterboxed ultrawide/tall/rotated/zoomed/
 * panned/Retina/multi-display rects (<= 0.5px round-trip accuracy), letterbox gutter click/hover/wheel
 * guards, aspect-ratio drift self-healing, unified single-cursor policy, and relative Pointer Lock.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { assertProperty, gen } from "../../../tests/_pbt.ts";
import {
  computePointerMoveDeadzone,
  computePortalFrameRect,
  extractDrawableSourceDims,
  guestPointToStagePoint,
  mapStageClientPointToPortal,
  resolvePortalStageCursorStyle,
  resolveRenderedContentDims,
  resolveStagePointerMetrics,
  shouldShowPortalOverlayCursor,
  stagePointToGuestPoint,
  stepRelativePointerLockCursor,
} from "../src/lib/portalStageCoords.ts";

const here = dirname(fileURLToPath(import.meta.url));
const desktopSrc = join(here, "..", "src");

function mapNormToHostLogical(
  nx: number,
  ny: number,
  bounds: { x: number; y: number; width: number; height: number },
): { x: number; y: number } {
  const maxX = bounds.x + Math.max(0, bounds.width - 1);
  const maxY = bounds.y + Math.max(0, bounds.height - 1);
  return {
    x: Math.min(maxX, Math.max(bounds.x, Math.round(bounds.x + Math.min(1, Math.max(0, nx)) * bounds.width))),
    y: Math.min(maxY, Math.max(bounds.y, Math.round(bounds.y + Math.min(1, Math.max(0, ny)) * bounds.height))),
  };
}

describe("T-043 Desktop Portal 1:1 Cursor Synchronization & Ergonomics", () => {
  test("1. Seeded PBT: letterboxed wide/ultrawide/tall/rotated/zoomed/panned/Retina/multi-display end-to-end round-trip accuracy <= 0.5px", () => {
    const scenarioGen = gen.record({
      stageLeft: gen.int(0, 480),
      stageTop: gen.int(0, 240),
      stageBorder: gen.int(0, 3),
      stageWidth: gen.int(320, 2560),
      stageHeight: gen.int(240, 1440),
      hostOriginX: gen.int(-3440, 3440),
      hostOriginY: gen.int(-1440, 1440),
      // Covers ultrawide (3440x1440), standard 16:10/16:9, and portrait/rotated screens
      contentWidth: gen.int(480, 3840),
      contentHeight: gen.int(480, 2160),
      dprScale: gen.constantFrom(1, 1.5, 2, 3),
      zoom: gen.float(0.5, 4.0),
      panX: gen.float(-320, 320),
      panY: gen.float(-240, 240),
      ux: gen.float(0.01, 0.99),
      uy: gen.float(0.01, 0.99),
    });

    assertProperty(
      scenarioGen,
      ({
        stageLeft,
        stageTop,
        stageBorder,
        stageWidth,
        stageHeight,
        hostOriginX,
        hostOriginY,
        contentWidth,
        contentHeight,
        dprScale,
        zoom,
        panX,
        panY,
        ux,
        uy,
      }) => {
        // Rendered canvas sits strictly inside `.portal-stage` border box
        const stageRect = {
          left: stageLeft,
          top: stageTop,
          width: stageWidth + stageBorder * 2,
          height: stageHeight + stageBorder * 2,
          clientLeft: stageBorder,
          clientTop: stageBorder,
          clientWidth: stageWidth,
          clientHeight: stageHeight,
        };
        const canvasRect = {
          left: stageLeft + stageBorder,
          top: stageTop + stageBorder,
          width: stageWidth,
          height: stageHeight,
        };
        const surface = resolveStagePointerMetrics(stageRect, canvasRect);
        assert.deepEqual(surface, canvasRect);
        // Without canvasRect (e.g. pre-paint), stripping CSS border yields exact same content surface
        assert.deepEqual(resolveStagePointerMetrics(stageRect, null), canvasRect);

        // Decoded Retina pixel buffer (2x/3x) keeps canonical logical dimensions intact
        const resolvedDims = resolveRenderedContentDims({
          frame: {
            width: Math.round(contentWidth * dprScale),
            height: Math.round(contentHeight * dprScale),
            logicalWidth: contentWidth,
            logicalHeight: contentHeight,
            displayScale: dprScale,
          },
          decoded: {
            width: Math.round(contentWidth * dprScale),
            height: Math.round(contentHeight * dprScale),
          },
        });
        assert.deepEqual(resolvedDims, { width: contentWidth, height: contentHeight });

        // Pick an exact remote host logical pixel on this display
        const hostBounds = { x: hostOriginX, y: hostOriginY, width: contentWidth, height: contentHeight };
        const localGuestX = Math.min(contentWidth - 1, Math.floor(ux * contentWidth));
        const localGuestY = Math.min(contentHeight - 1, Math.floor(uy * contentHeight));
        const expectedHostX = hostOriginX + localGuestX;
        const expectedHostY = hostOriginY + localGuestY;

        // Forward project remote pixel -> stage CSS px -> client viewport px
        const stagePt = guestPointToStagePoint(localGuestX, localGuestY, {
          stageWidth: surface.width,
          stageHeight: surface.height,
          contentWidth,
          contentHeight,
          zoom,
          panX,
          panY,
        });
        const clientX = surface.left + stagePt.x;
        const clientY = surface.top + stagePt.y;

        // Inverse map client viewport px -> normalized [0,1] -> host logical px
        const mapped = mapStageClientPointToPortal({
          clientX,
          clientY,
          surfaceRect: surface,
          contentWidth,
          contentHeight,
          zoom,
          panX,
          panY,
        });
        assert.equal(mapped.inside, true);
        assert.ok(Math.abs(mapped.guestX - localGuestX) <= 0.5, `guestX drift > 0.5px: ${localGuestX} vs ${mapped.guestX}`);
        assert.ok(Math.abs(mapped.guestY - localGuestY) <= 0.5, `guestY drift > 0.5px: ${localGuestY} vs ${mapped.guestY}`);

        const injectedHost = mapNormToHostLogical(mapped.nx, mapped.ny, hostBounds);
        assert.ok(
          Math.abs(injectedHost.x - expectedHostX) <= 0.5,
          `host X round-trip drift > 0.5px: expected ${expectedHostX}, got ${injectedHost.x}`,
        );
        assert.ok(
          Math.abs(injectedHost.y - expectedHostY) <= 0.5,
          `host Y round-trip drift > 0.5px: expected ${expectedHostY}, got ${injectedHost.y}`,
        );
      },
      { name: "desktop-portal-cursor-sync-roundtrip", seed: 4302, runs: 400 },
    );
  });

  test("2. Ultrawide letterboxed stage (exact 21:9 inside 3:2 modal) accurately distinguishes interior vs top/bottom black bars", () => {
    // Matches the exact letterbox geometry observed in desktop modal (1090x724 CSS stage hosting 3440x1440 ultrawide)
    const surface = { left: 100, top: 80, width: 1090, height: 724 };
    const rect = computePortalFrameRect({
      stageWidth: surface.width,
      stageHeight: surface.height,
      contentWidth: 3440,
      contentHeight: 1440,
    });
    assert.ok(rect.top > 120, `expected top letterbox bar > 120px, got ${rect.top}`);
    assert.ok(surface.height - (rect.top + rect.height) > 120, "expected symmetric bottom letterbox bar > 120px");

    // Click inside top black gutter -> inside=false (ignored cleanly!)
    const topBar = mapStageClientPointToPortal({
      clientX: surface.left + surface.width / 2,
      clientY: surface.top + rect.top * 0.5,
      surfaceRect: surface,
      contentWidth: 3440,
      contentHeight: 1440,
    });
    assert.equal(topBar.inside, false);

    // Click inside bottom black gutter -> inside=false
    const botBar = mapStageClientPointToPortal({
      clientX: surface.left + surface.width / 2,
      clientY: surface.top + rect.top + rect.height + 40,
      surfaceRect: surface,
      contentWidth: 3440,
      contentHeight: 1440,
    });
    assert.equal(botBar.inside, false);

    // Click exact center of rendered remote desktop -> inside=true, nx=0.5, ny=0.5
    const center = mapStageClientPointToPortal({
      clientX: surface.left + rect.left + rect.width / 2,
      clientY: surface.top + rect.top + rect.height / 2,
      surfaceRect: surface,
      contentWidth: 3440,
      contentHeight: 1440,
    });
    assert.equal(center.inside, true);
    assert.ok(Math.abs(center.nx - 0.5) < 1e-6);
    assert.ok(Math.abs(center.ny - 0.5) < 1e-6);
  });

  test("3. resolveRenderedContentDims heals stale metadata aspect-ratio drift on dynamic resolution/orientation changes", () => {
    // Stale 1280x800 metadata while real decoded bitmap switched to 3440x1440 ultrawide -> adopt decoded pixels immediately
    const healed = resolveRenderedContentDims({
      frame: { width: 1280, height: 800, logicalWidth: 1280, logicalHeight: 800 },
      decoded: { width: 1720, height: 720 },
    });
    assert.deepEqual(healed, { width: 1720, height: 720 });

    // Even-pixel rounding on Retina downscale (1728x1117 -> 1600x1034, ~0.06% diff) preserves canonical logical dims
    const kept = resolveRenderedContentDims({
      frame: { width: 1600, height: 1034, logicalWidth: 1728, logicalHeight: 1117 },
      decoded: { width: 1600, height: 1034 },
    });
    assert.deepEqual(kept, { width: 1728, height: 1117 });

    assert.deepEqual(extractDrawableSourceDims({ displayWidth: 1920, displayHeight: 1080 }), { width: 1920, height: 1080 });
    assert.deepEqual(extractDrawableSourceDims({ naturalWidth: 1440, naturalHeight: 900 }), { width: 1440, height: 900 });
    assert.deepEqual(extractDrawableSourceDims({ width: 1280, height: 720 }), { width: 1280, height: 720 });
  });

  test("4. Unified single-cursor policy, sub-pixel deadzone, and drift-free Relative Pointer Lock math", () => {
    // Active OS desktop stream inside content rect hides duplicate local arrow cursor -> ZERO double-cursor desync
    assert.equal(
      resolvePortalStageCursorStyle({
        controlMode: "pointer",
        zoom: 1,
        showRemoteCursor: true,
        insideContent: true,
        pointerLocked: false,
        isOsDesktopStream: true,
        hasLiveFrame: true,
      }),
      "none",
    );
    // Moving into the black letterbox bar restores local default cursor so pointer never vanishes
    assert.equal(
      resolvePortalStageCursorStyle({
        controlMode: "pointer",
        zoom: 1,
        showRemoteCursor: true,
        insideContent: false,
        pointerLocked: false,
        isOsDesktopStream: true,
        hasLiveFrame: true,
      }),
      "default",
    );
    // CDP remote browser preserves dynamic CSS cursor (e.g. pointer/text) since browser frame does not bake OS arrow
    assert.equal(
      resolvePortalStageCursorStyle({
        controlMode: "pointer",
        zoom: 1,
        showRemoteCursor: true,
        remoteCursorStyle: "pointer",
        insideContent: true,
        pointerLocked: false,
        isOsDesktopStream: false,
        hasLiveFrame: true,
      }),
      "pointer",
    );
    // Overlay cursor exclusivity remains intact
    assert.equal(
      shouldShowPortalOverlayCursor({
        hasLiveFrame: true,
        controlMode: "pointer",
        showRemoteCursor: true,
        hovering: true,
        agentCursorActive: false,
        hasExternalGhostPointer: false,
      }),
      false,
    );

    // Deadzone scales below 0.35px even on 3440px ultrawide & 3840px 4K screens
    const dz4k = computePointerMoveDeadzone(3840, 2160);
    assert.ok(dz4k * 3840 <= 0.36, `expected <= 0.36px deadzone on 4K, got ${dz4k * 3840}px`);

    // Relative Pointer Lock accumulates exact movementX/Y without drift and clamps cleanly to [0, 1]
    let cur = { nx: 0.5, ny: 0.5 };
    cur = stepRelativePointerLockCursor(cur, 100, -50, 1000, 500);
    assert.ok(Math.abs(cur.nx - 0.6) < 1e-9);
    assert.ok(Math.abs(cur.ny - 0.4) < 1e-9);
    cur = stepRelativePointerLockCursor(cur, -100, 50, 1000, 500);
    assert.ok(Math.abs(cur.nx - 0.5) < 1e-9);
    assert.ok(Math.abs(cur.ny - 0.5) < 1e-9);
    cur = stepRelativePointerLockCursor(cur, 99_999, -99_999, 1000, 500);
    assert.deepEqual(cur, { nx: 1, ny: 0 });
  });

  test("5. PortalRemoteStage, PortalViewerModal, and PortalTabPane wire exact canvas rect, gutter guard, and Pointer Lock toggle cleanly", () => {
    const stageSrc = readFileSync(join(desktopSrc, "components", "PortalRemoteStage.tsx"), "utf8");
    const modalSrc = readFileSync(join(desktopSrc, "components", "PortalViewerModal.tsx"), "utf8");
    const tabSrc = readFileSync(join(desktopSrc, "components", "PortalTabPane.tsx"), "utf8");

    assert.match(stageSrc, /resolveStagePointerMetrics/);
    assert.match(stageSrc, /resolveRenderedContentDims/);
    assert.match(stageSrc, /resolvePortalStageCursorStyle/);
    assert.match(stageSrc, /computePointerMoveDeadzone/);
    assert.match(stageSrc, /usePortalPointerLock/);
    assert.match(stageSrc, /if \(!pt\.inside\) return;/);
    assert.match(stageSrc, /if \(!pt\.inside && !dragBtnRef\.current\) return;/);
    assert.match(modalSrc, /pointerLockActive=\{pointerLockActive/);
    assert.match(tabSrc, /pointerLockActive=\{pointerLockActive/);

    // Verify zero stale stagePointToGuestPoint(clientX - r.left) bypassing border/canvas rect
    assert.doesNotMatch(stageSrc, /stagePointToGuestPoint\(clientX - r\.left/);
  });
});
