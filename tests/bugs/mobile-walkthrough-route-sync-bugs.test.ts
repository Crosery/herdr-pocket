import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import {
  MOBILE_WALKTHROUGH_ROUTES,
  activateWalkthrough,
  createInitialWalkthroughState,
  resolveWalkthroughDisplayHint,
  stepWalkthroughTo,
  syncWalkthroughPathname,
} from "../../apps/mobile/src/lib/mobileWalkthrough.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");

test("MW-01: tapping an online computer during walkthrough step 1 syncs overlay to Agents without duplicating hint or altering styling", () => {
  const overlaySrc = readFileSync(
    path.join(REPO_ROOT, "apps/mobile/src/components/MobileWalkthroughOverlay.tsx"),
    "utf8",
  );
  const devicesSrc = readFileSync(
    path.join(REPO_ROOT, "apps/mobile/src/app/(tabs)/devices.tsx"),
    "utf8",
  );

  // Confirm Devices screen still navigates host taps to `/agents` with host filter param.
  assert.ok(devicesSrc.includes('pathname: "/agents", params: { host: d.id }'));

  // Reproduce exact Android API 34 QA flow:
  // Demo enters `/` -> tour opens step 0 (`/devices`) -> settles on `/devices` -> user taps host -> `/agents`.
  const opened = activateWalkthrough(createInitialWalkthroughState(), "/");
  assert.equal(opened.navigateTo, "/devices");
  const onDevices = syncWalkthroughPathname(opened.state, "/devices");
  assert.equal(onDevices.step, 0);
  assert.equal(onDevices.pendingRoute, null);

  const afterHostTap = syncWalkthroughPathname(onDevices, "/agents");
  assert.equal(afterHostTap.step, 1);
  assert.equal(MOBILE_WALKTHROUGH_ROUTES[afterHostTap.step], "/agents");
  assert.equal(afterHostTap.pendingRoute, null);

  // Step 2 (Agents) Next button still advances cleanly to Assistant (`/`).
  const toAssistant = stepWalkthroughTo(afterHostTap, 2, "/agents");
  assert.equal(toAssistant.navigateTo, "/");
  assert.equal(toAssistant.state.step, 2);

  // Truthful single hint check: while still on `/agents` before `/` commits, hint must not claim Assistant yet.
  const pendingHint = resolveWalkthroughDisplayHint(
    toAssistant.state.step,
    "当前已切到真实「助理」页，点下一步看最后一步",
    "/agents",
    toAssistant.state.pendingRoute,
  );
  assert.equal(pendingHint.includes("当前已切到真实「助理」页"), false);

  // Overlay structural invariants: single compass navigation hint row + preserved styling + safe async close.
  assert.equal((overlaySrc.match(/name="compass-outline"/g) ?? []).length, 1);
  assert.ok(overlaySrc.includes("syncWalkthroughPathname"));
  assert.ok(overlaySrc.includes("resolveWalkthroughDisplayHint"));
  assert.ok(overlaySrc.includes("backgroundColor: p.surface"));
  assert.ok(overlaySrc.includes("borderColor: p.primary"));
  assert.ok(overlaySrc.includes("borderRadius: radius.card"));
  const closeStart = overlaySrc.indexOf("const closeTour");
  assert.ok(closeStart >= 0, "closeTour handler must exist");
  const returnIdx = overlaySrc.indexOf("return (", closeStart);
  assert.ok(returnIdx > closeStart, "render return must follow closeTour");
  const closeBody = overlaySrc.slice(closeStart, returnIdx);
  assert.equal(
    closeBody.includes("setTourState(deactivateWalkthrough())"),
    false,
    "closeTour must not reset tourState before active turns false (prevents /devices bounce during async close)",
  );
});
