/**
 * Pure behavioral regression tests for Round-3 R3-A fixes:
 *  1. Desktop collapsed SessionPortalPiP top clearance & sizing invariants.
 *  2. Desktop Settings Alerts sound studio filtering, volume snapping, and scene invariants.
 *  3. Narrow H5 ExperimentalSessionsHubWeb scope panel height budget & queue-pill hysteresis.
 *
 * Strictly imports real production `.ts` modules with zero filesystem reads or source scraping.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  PIP_COLLAPSED_CLEARANCE_GAP_PX,
  PIP_COLLAPSED_DEFAULT_HEIGHT_PX,
  PIP_COLLAPSED_MIN_HEIGHT_PX,
  PIP_COLLAPSED_TOP_COMPACT_PX,
  PIP_COLLAPSED_TOP_DEFAULT_PX,
  PIP_MARGIN,
  PIP_MAX_H,
  PIP_MAX_W,
  PIP_MIN_H,
  PIP_MIN_W,
  clampPipPos,
  clampPipSize,
  computeCollapsedPipClearancePx,
  shouldReserveCollapsedPipClearance,
} from "../src/lib/pipCollapsedClearance.ts";
import {
  ALERT_SOUND_SCENES,
  ALERT_VOLUME_STEPS,
  filterAlertSoundCards,
  nearestAlertVolumeStep,
  shouldShowCustomAlertSoundCard,
  type SoundCardDescriptor,
  type SoundFilterTab,
} from "../src/lib/alertSoundStudioLayout.ts";
import {
  H5_SCOPE_MAX_HEIGHT_NORMAL_RATIO,
  H5_SCOPE_MAX_HEIGHT_SHORT_CAP_PX,
  H5_SCOPE_MAX_HEIGHT_SHORT_RATIO,
  H5_SCOPE_MIN_HEIGHT_PX,
  H5_SCOPE_PANEL_MAX_H_CSS_VAR,
  H5_SHORT_VIEWPORT_MAX_HEIGHT_PX,
  H5_STAGE_MIN_H_CSS_VAR,
  applyH5ScopePanelBudget,
  computeH5ScopePanelBudget,
  nextPastQueueState,
} from "../src/mobile/h5ScopePanelLayout.ts";

describe("b33 r3 desktop collapsed SessionPortalPiP clearance & clamping", () => {
  test("reserves top clearance only for docked collapsed chat-mode desktop PiP", () => {
    const base = {
      visible: true,
      hasItems: true,
      collapsed: true,
      isTuckedToHeader: false,
      mode: "chat" as const,
      isDragged: false,
      hasSecondaryTopOffset: false,
      insideMobileShell: false,
    };

    assert.equal(shouldReserveCollapsedPipClearance(base), true);
    assert.equal(shouldReserveCollapsedPipClearance({ ...base, visible: false }), false);
    assert.equal(shouldReserveCollapsedPipClearance({ ...base, hasItems: false }), false);
    assert.equal(shouldReserveCollapsedPipClearance({ ...base, collapsed: false }), false);
    assert.equal(shouldReserveCollapsedPipClearance({ ...base, isTuckedToHeader: true }), false);
    assert.equal(shouldReserveCollapsedPipClearance({ ...base, mode: "term" }), false);
    assert.equal(shouldReserveCollapsedPipClearance({ ...base, isDragged: true }), false);
    assert.equal(shouldReserveCollapsedPipClearance({ ...base, hasSecondaryTopOffset: true }), false);
    assert.equal(shouldReserveCollapsedPipClearance({ ...base, insideMobileShell: true }), false);
  });

  test("computes monotonic clearance strictly covering pill top offset, height, and gap", () => {
    const compactDefault = computeCollapsedPipClearancePx(0, true);
    assert.equal(
      compactDefault,
      PIP_COLLAPSED_TOP_COMPACT_PX + PIP_COLLAPSED_DEFAULT_HEIGHT_PX + PIP_COLLAPSED_CLEARANCE_GAP_PX,
    );

    const normalDefault = computeCollapsedPipClearancePx(Number.NaN, false);
    assert.equal(
      normalDefault,
      PIP_COLLAPSED_TOP_DEFAULT_PX + PIP_COLLAPSED_DEFAULT_HEIGHT_PX + PIP_COLLAPSED_CLEARANCE_GAP_PX,
    );

    const tiny = computeCollapsedPipClearancePx(12, true);
    assert.equal(
      tiny,
      PIP_COLLAPSED_TOP_COMPACT_PX + PIP_COLLAPSED_MIN_HEIGHT_PX + PIP_COLLAPSED_CLEARANCE_GAP_PX,
    );

    let prev = computeCollapsedPipClearancePx(PIP_COLLAPSED_MIN_HEIGHT_PX, true);
    for (let h = PIP_COLLAPSED_MIN_HEIGHT_PX; h <= 96; h += 4) {
      const next = computeCollapsedPipClearancePx(h, true);
      assert.ok(next >= prev, `clearance must be non-decreasing for h=${h}`);
      assert.ok(next >= PIP_COLLAPSED_TOP_COMPACT_PX + h + PIP_COLLAPSED_CLEARANCE_GAP_PX);
      prev = next;
    }
  });

  test("clamps PiP dimensions and coordinates strictly inside narrow split panes", () => {
    const narrow = clampPipSize(328, 224, 218, 640);
    assert.ok(narrow.w <= 218 - PIP_MARGIN * 2);
    assert.ok(narrow.h <= 640 - PIP_MARGIN * 2);
    assert.ok(narrow.w >= 116);
    assert.ok(narrow.h >= 100);

    const wide = clampPipSize(1200, 900, 1440, 900);
    assert.equal(wide.w, PIP_MAX_W);
    assert.equal(wide.h, PIP_MAX_H);

    const floor = clampPipSize(10, 10, 1200, 800);
    assert.equal(floor.w, PIP_MIN_W);
    assert.equal(floor.h, PIP_MIN_H);

    const pos = clampPipPos(-50, 999, 198, 44, 218, 640);
    assert.equal(pos.x, PIP_MARGIN);
    assert.equal(pos.y, 640 - 44 - PIP_MARGIN);
  });
});

describe("b33 r3 settings alerts sound studio layout helpers", () => {
  const sampleCards: readonly SoundCardDescriptor[] = [
    { id: "chime:soft", category: "featured" },
    { id: "chime:thump", category: "featured" },
    { id: "system:default", category: "system" },
    { id: "system:glass", category: "system" },
    { id: "none", category: "custom" },
  ];

  test("exposes all three alert scenes and preserves every preset across filter tabs", () => {
    assert.deepEqual(
      ALERT_SOUND_SCENES.map((s) => s.id),
      ["blocked", "done", "error"],
    );
    assert.equal(filterAlertSoundCards(sampleCards, "all").length, sampleCards.length);
    assert.deepEqual(
      filterAlertSoundCards(sampleCards, "featured").map((c) => c.id),
      ["chime:soft", "chime:thump"],
    );
    assert.deepEqual(
      filterAlertSoundCards(sampleCards, "system").map((c) => c.id),
      ["system:default", "system:glass"],
    );
    assert.deepEqual(
      filterAlertSoundCards(sampleCards, "custom").map((c) => c.id),
      ["none"],
    );

    const tabs: SoundFilterTab[] = ["all", "featured", "system", "custom"];
    for (const tab of tabs) {
      assert.equal(
        shouldShowCustomAlertSoundCard(tab),
        tab === "all" || tab === "custom",
      );
    }
  });

  test("snaps arbitrary and non-finite volumes to valid discrete steps", () => {
    const allowed = new Set(ALERT_VOLUME_STEPS.map((s) => s.value));
    for (const raw of [-1, 0, 0.2, 0.37, 0.5, 0.63, 0.88, 1.5, Number.NaN]) {
      const snapped = nearestAlertVolumeStep(raw);
      assert.equal(allowed.has(snapped), true, `snapped value ${snapped} for ${raw} must be a valid step`);
    }
    assert.equal(nearestAlertVolumeStep(0.1), 0.25);
    assert.equal(nearestAlertVolumeStep(0.49), 0.5);
    assert.equal(nearestAlertVolumeStep(0.76), 0.75);
    assert.equal(nearestAlertVolumeStep(0.95), 1.0);
  });
});

describe("b33 r3 narrow H5 sessions hub scope panel height budget", () => {
  test("never starves sessions scroll area across normal and short viewport heights", () => {
    const heights = [568, 640, 700, 720, 844, 932, 1080];
    for (const vh of heights) {
      const budget = computeH5ScopePanelBudget(vh);
      assert.ok(budget !== null, `expected budget for vh=${vh}`);
      assert.ok(budget.scopeMaxHeightPx >= H5_SCOPE_MIN_HEIGHT_PX);
      assert.ok(budget.scopeMaxHeightPx <= vh * 0.4, `scope cap ${budget.scopeMaxHeightPx} too tall for vh=${vh}`);
      assert.ok(budget.minScrollHeightPx >= 160);
      if (vh <= H5_SHORT_VIEWPORT_MAX_HEIGHT_PX) {
        assert.ok(
          budget.scopeMaxHeightPx <= H5_SCOPE_MAX_HEIGHT_SHORT_CAP_PX,
          `short viewport vh=${vh} must enforce short cap <= ${H5_SCOPE_MAX_HEIGHT_SHORT_CAP_PX}, got ${budget.scopeMaxHeightPx}`,
        );
        const expectedShort = Math.max(
          H5_SCOPE_MIN_HEIGHT_PX,
          Math.min(H5_SCOPE_MAX_HEIGHT_SHORT_CAP_PX, Math.round(vh * H5_SCOPE_MAX_HEIGHT_SHORT_RATIO)),
        );
        assert.equal(budget.scopeMaxHeightPx, expectedShort);
        assert.ok(
          budget.scopeMaxHeightPx < Math.round(vh * H5_SCOPE_MAX_HEIGHT_NORMAL_RATIO),
          `short viewport vh=${vh} cap ${budget.scopeMaxHeightPx} must stay strictly below normal ratio height`,
        );
      }
      const remainingAfterChrome = vh - 56 - 73 - budget.scopeMaxHeightPx;
      assert.ok(
        remainingAfterChrome >= 230,
        `expected >= 230px left for sessions list at vh=${vh}, got ${remainingAfterChrome}px`,
      );
    }
  });

  test("returns null and clears CSS variables when container height is unmeasured (no guessed fallback height)", () => {
    assert.equal(computeH5ScopePanelBudget(0), null);
    assert.equal(computeH5ScopePanelBudget(-100), null);
    assert.equal(computeH5ScopePanelBudget(Number.NaN), null);
    assert.equal(computeH5ScopePanelBudget(Number.POSITIVE_INFINITY), null);

    const props = new Map<string, string>();
    const makeEl = (clientHeight: number) =>
      ({
        clientHeight,
        style: {
          setProperty: (k: string, v: string) => { props.set(k, v); },
          removeProperty: (k: string) => { props.delete(k); },
        },
      }) as unknown as HTMLElement;

    const measured = applyH5ScopePanelBudget(makeEl(844));
    assert.ok(measured !== null);
    assert.equal(props.get(H5_SCOPE_PANEL_MAX_H_CSS_VAR), `${measured.scopeMaxHeightPx}px`);
    assert.equal(props.get(H5_STAGE_MIN_H_CSS_VAR), `${measured.minScrollHeightPx}px`);

    assert.equal(applyH5ScopePanelBudget(makeEl(0)), null);
    assert.equal(props.has(H5_SCOPE_PANEL_MAX_H_CSS_VAR), false);
    assert.equal(props.has(H5_STAGE_MIN_H_CSS_VAR), false);

    const makeBox = (top: number, bottom: number) =>
      ({
        getBoundingClientRect: () => ({ top, bottom }),
      }) as unknown as HTMLElement;

    assert.equal(nextPastQueueState(makeBox(100, 700), null, true), false);
    assert.equal(nextPastQueueState(makeBox(100, 700), makeBox(110, 180), false), false);
    assert.equal(nextPastQueueState(makeBox(100, 700), makeBox(20, 99), false), true);
    // Inside hysteresis band: stays visible when previously shown
    assert.equal(nextPastQueueState(makeBox(100, 700), makeBox(40, 110), true), true);
  });
});
