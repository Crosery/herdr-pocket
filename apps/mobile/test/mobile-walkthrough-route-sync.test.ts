import assert from "node:assert/strict";
import test from "node:test";
import {
  MOBILE_WALKTHROUGH_ROUTES,
  MOBILE_WALKTHROUGH_ROUTE_LABELS,
  activateWalkthrough,
  createInitialWalkthroughState,
  deactivateWalkthrough,
  normalizeWalkthroughTabRoute,
  resolveWalkthroughDisplayHint,
  stepIndexForWalkthroughRoute,
  stepWalkthroughTo,
  syncWalkthroughPathname,
  type MobileTourRoute,
} from "../src/lib/mobileWalkthrough.ts";

const STEP_HINTS: readonly string[] = [
  "当前已切到真实「设备」页，可以直接点「添加设备」试试",
  "当前已切到真实「Agents」页，点开任意任务或点下一步继续",
  "当前已切到真实「助理」页，点下一步看最后一步",
  "你刚才看的全部都是真实页面，点完成即可开始使用",
];

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test("demo entry -> step 1 on Devices -> tapping online computer switches to Agents and syncs card without fighting route params", () => {
  // 1. User enters demo (`connect.tsx` replaces to "/"), walkthrough activates at step 0 (`/devices`).
  let state = createInitialWalkthroughState();
  const opened = activateWalkthrough(state, "/");
  assert.equal(opened.navigateTo, "/devices");
  assert.equal(opened.state.step, 0);
  assert.equal(opened.state.pendingRoute, "/devices");
  state = opened.state;

  // On the transient frame while pathname is still "/", hint must NOT falsely claim we are on Devices.
  const transientHint = resolveWalkthroughDisplayHint(state.step, STEP_HINTS[0]!, "/", state.pendingRoute);
  assert.equal(transientHint.includes("当前已切到真实「设备」页"), false);
  assert.ok(transientHint.includes("设备"));

  // Even if sync runs while still on origin route "/", step must not snap to step 2 (Assistant).
  state = syncWalkthroughPathname(state, "/");
  assert.equal(state.step, 0);
  assert.equal(state.pendingRoute, "/devices");

  // 2. Expo Router finishes navigating to `/devices`.
  state = syncWalkthroughPathname(state, "/devices");
  assert.equal(state.step, 0);
  assert.equal(state.pendingRoute, null);
  assert.equal(
    resolveWalkthroughDisplayHint(state.step, STEP_HINTS[0]!, "/devices", state.pendingRoute),
    STEP_HINTS[0],
  );

  // 3. User taps an online computer in `devices.tsx`, which navigates to `/agents?host=<id>`.
  //    `usePathname()` reports `/agents`; step MUST immediately sync to Agents (step 1)
  //    without issuing any competing `router.navigate("/agents")` that would strip `?host=...`.
  state = syncWalkthroughPathname(state, "/agents");
  assert.equal(state.step, 1);
  assert.equal(MOBILE_WALKTHROUGH_ROUTES[state.step], "/agents");
  assert.equal(state.pendingRoute, null);

  const agentsHint = resolveWalkthroughDisplayHint(state.step, STEP_HINTS[1]!, "/agents", state.pendingRoute);
  assert.equal(agentsHint, STEP_HINTS[1]);
  assert.equal(agentsHint.includes("设备"), false);

  // 4. Pressing Back to `/devices` syncs cleanly back to step 0.
  state = syncWalkthroughPathname(state, "/devices");
  assert.equal(state.step, 0);
});

test("replay from Settings, rapid Next/Prev taps, and non-tab stack routes stay consistent", () => {
  // Replay triggered from `/settings` navigates to `/devices` without snapping to step 3 while in flight.
  let state = createInitialWalkthroughState();
  const opened = activateWalkthrough(state, "/settings");
  assert.equal(opened.navigateTo, "/devices");
  assert.equal(opened.state.step, 0);
  state = syncWalkthroughPathname(opened.state, "/settings");
  assert.equal(state.step, 0);
  state = syncWalkthroughPathname(state, "/devices");
  assert.equal(state.step, 0);
  assert.equal(state.pendingRoute, null);

  // Rapid double-tap on Next before `/agents` settles: `/devices` -> step 1 (`/agents`) -> step 2 (`/`).
  const next1 = stepWalkthroughTo(state, 1, "/devices");
  assert.equal(next1.navigateTo, "/agents");
  const next2 = stepWalkthroughTo(next1.state, 2, "/devices");
  assert.equal(next2.navigateTo, "/");
  assert.equal(next2.state.step, 2);
  assert.equal(next2.state.pendingRoute, "/");

  // Intermediate `/agents` frame arrives first — must NOT yank step back to 1.
  state = syncWalkthroughPathname(next2.state, "/agents");
  assert.equal(state.step, 2);
  assert.equal(state.pendingRoute, "/");

  // Final `/` arrives — settles cleanly.
  state = syncWalkthroughPathname(state, "/");
  assert.equal(state.step, 2);
  assert.equal(state.pendingRoute, null);

  // Non-tab stack routes (`/pair-new`, `/scan`, `/agent/dev/t1`) keep current step and honest hint.
  state = syncWalkthroughPathname(state, "/pair-new");
  assert.equal(state.step, 2);
  const stackHint = resolveWalkthroughDisplayHint(state.step, STEP_HINTS[2]!, "/pair-new", state.pendingRoute);
  assert.equal(stackHint.includes("当前已切到真实"), false);

  // Deactivate resets state cleanly for subsequent sessions.
  const reset = deactivateWalkthrough();
  assert.equal(reset.active, false);
  assert.equal(reset.step, 0);
  assert.equal(reset.pendingRoute, null);
});

test("route normalization handles group prefixes, trailing slashes, query strings, and non-tab routes", () => {
  assert.equal(normalizeWalkthroughTabRoute("/"), "/");
  assert.equal(normalizeWalkthroughTabRoute("/index"), "/");
  assert.equal(normalizeWalkthroughTabRoute("/(tabs)"), "/");
  assert.equal(normalizeWalkthroughTabRoute("/(tabs)/"), "/");
  assert.equal(normalizeWalkthroughTabRoute("/(tabs)/devices/"), "/devices");
  assert.equal(normalizeWalkthroughTabRoute("/agents?host=mac-1"), "/agents");
  assert.equal(normalizeWalkthroughTabRoute("/settings#tour"), "/settings");
  assert.equal(normalizeWalkthroughTabRoute("/pair-new"), null);
  assert.equal(normalizeWalkthroughTabRoute("/scan"), null);
  assert.equal(normalizeWalkthroughTabRoute("/agent/host-1/hc:t1"), null);
  assert.equal(normalizeWalkthroughTabRoute(""), null);
  assert.equal(normalizeWalkthroughTabRoute(undefined), null);
});

test("2,000-step deterministic PBT: settled tab route always matches active walkthrough step & truthful hint", () => {
  const rng = mulberry32(0x323_2026);
  const allPaths: readonly string[] = [
    "/devices",
    "/agents",
    "/agents?host=demo-mac",
    "/",
    "/settings",
    "/(tabs)/agents",
    "/pair-new",
    "/scan",
    "/agent/demo/t1",
  ];
  let pathname: string = "/";
  let state = createInitialWalkthroughState();

  for (let i = 0; i < 2000; i++) {
    const roll = rng();
    if (!state.active) {
      if (roll < 0.7) {
        const opened = activateWalkthrough(state, pathname);
        state = opened.state;
        if (opened.navigateTo && rng() < 0.85) {
          pathname = opened.navigateTo;
        }
      } else {
        pathname = allPaths[Math.floor(rng() * allPaths.length)]!;
      }
    } else if (roll < 0.08) {
      state = deactivateWalkthrough();
      continue;
    } else if (roll < 0.45) {
      // Explicit Next / Prev button press
      const delta = rng() < 0.65 ? 1 : -1;
      const tr = stepWalkthroughTo(state, state.step + delta, pathname);
      state = tr.state;
      if (tr.navigateTo && rng() < 0.85) {
        pathname = tr.navigateTo;
      }
    } else {
      // External / user-initiated navigation (tapping an online computer, tapping bottom tab, pushing stack route)
      pathname = allPaths[Math.floor(rng() * allPaths.length)]!;
    }

    state = syncWalkthroughPathname(state, pathname);
    assert.ok(state.step >= 0 && state.step < MOBILE_WALKTHROUGH_ROUTES.length, `step out of range at iter ${i}`);
    assert.ok(state.inFlightRoutes.length <= MOBILE_WALKTHROUGH_ROUTES.length, `inFlightRoutes unbounded at iter ${i}`);

    if (!state.active) continue;
    const norm = normalizeWalkthroughTabRoute(pathname);
    const stepRoute: MobileTourRoute = MOBILE_WALKTHROUGH_ROUTES[state.step]!;

    // Invariant 1: Whenever no programmatic navigation is pending and user is on a tab route,
    // the walkthrough card step MUST match the visible tab route 100%.
    if (state.pendingRoute === null && norm !== null) {
      assert.equal(
        stepRoute,
        norm,
        `iter ${i}: settled tab route ${norm} disagreed with walkthrough step ${state.step} (${stepRoute})`,
      );
      assert.equal(state.step, stepIndexForWalkthroughRoute(norm));
    }

    // Invariant 2: The single navigation hint must NEVER claim "当前已切到真实「<X>」页" for a tab X !== visible norm.
    const hint = resolveWalkthroughDisplayHint(state.step, STEP_HINTS[state.step]!, pathname, state.pendingRoute);
    for (const r of MOBILE_WALKTHROUGH_ROUTES) {
      const label = MOBILE_WALKTHROUGH_ROUTE_LABELS[r];
      if (r !== norm) {
        assert.equal(
          hint.includes(`当前已切到真实「${label}」页`),
          false,
          `iter ${i}: hint falsely claimed "${label}" while visible pathname was "${pathname}": ${hint}`,
        );
      }
    }
  }
});
