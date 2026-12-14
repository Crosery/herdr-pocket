import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { resolve } from "node:path";
import { describe, it } from "node:test";
import ts from "typescript";
import {
  ENERGY_CLOCK_SECOND_TICK_MS,
  NATIVE_POWER_STATE_EVENT,
  NATIVE_WINDOW_VISIBILITY_EVENT,
  getEnergyClockDiagnostics,
  isWindowEffectivelyHidden,
  resetEnergyClockForTest,
  setNativeWindowVisibility,
  subscribeSecondTick,
  subscribeWindowVisibility,
} from "../src/lib/energyClock.ts";
import {
  browserSpacesStore,
  clearBrowserSpacePreviews,
  updateBrowserSpacePreview,
} from "../src/lib/browserSpaces.ts";

registerHooks({
  load(url, context, nextLoad) {
    if (!url.endsWith(".tsx")) return nextLoad(url, context);
    const { outputText } = ts.transpileModule(readFileSync(new URL(url), "utf8"), {
      compilerOptions: {
        jsx: ts.JsxEmit.ReactJSX,
        module: ts.ModuleKind.ESNext,
        target: ts.ScriptTarget.ES2022,
      },
    });
    return { format: "module", source: outputText, shortCircuit: true };
  },
});

const { applyMemoryPressureCacheTrim } = await import("../src/lib/memoryPressureCleanup.ts");

const DESKTOP_SRC = resolve(import.meta.dirname, "../src");

describe("Desktop Coalesced Energy Clock, Occlusion Gating & Memory Trimming (0328)", () => {
  it("coalesces 500 concurrent 1-second subscribers onto a single OS timer and stops cleanly at 0", () => {
    resetEnergyClockForTest();
    let realSetIntervalCalls = 0;
    let realClearIntervalCalls = 0;
    let activeCb: (() => void) | null = null;
    const origSetInterval = globalThis.setInterval;
    const origClearInterval = globalThis.clearInterval;

    (globalThis as unknown as { setInterval: typeof setInterval }).setInterval = ((
      fn: () => void,
      ms?: number,
    ) => {
      realSetIntervalCalls += 1;
      assert.equal(ms, ENERGY_CLOCK_SECOND_TICK_MS);
      activeCb = fn;
      return { unref() {} } as unknown as ReturnType<typeof setInterval>;
    }) as typeof setInterval;
    (globalThis as unknown as { clearInterval: typeof clearInterval }).clearInterval = (() => {
      realClearIntervalCalls += 1;
      activeCb = null;
    }) as typeof clearInterval;

    try {
      const counts = new Array<number>(500).fill(0);
      const unsubs: Array<() => void> = [];
      for (let i = 0; i < 500; i += 1) {
        unsubs.push(
          subscribeSecondTick(() => {
            if (i === 13) throw new Error("isolated subscriber fault");
            counts[i] = (counts[i] ?? 0) + 1;
          }),
        );
      }

      const diagMounted = getEnergyClockDiagnostics();
      assert.equal(diagMounted.secondSubscribers, 500);
      assert.equal(diagMounted.secondTimerActive, true);
      assert.equal(realSetIntervalCalls, 1, "500 subscribers must share exactly ONE OS interval");

      // Fire 3 coalesced ticks -> all 499 healthy subscribers receive 3 ticks with only 3 timer wakes.
      assert.ok(activeCb);
      activeCb!();
      activeCb!();
      activeCb!();

      for (let i = 0; i < 500; i += 1) {
        assert.equal(counts[i], i === 13 ? 0 : 3);
      }
      const diagAfterTicks = getEnergyClockDiagnostics();
      assert.equal(diagAfterTicks.totalTimerFires, 3);
      assert.equal(diagAfterTicks.totalListenerDeliveries, 1500);

      // Unsubscribe all 500 -> timer MUST stop cleanly with 0 leaked intervals.
      for (const off of unsubs) off();
      const diagEmpty = getEnergyClockDiagnostics();
      assert.equal(diagEmpty.secondSubscribers, 0);
      assert.equal(diagEmpty.secondTimerActive, false);
      assert.equal(realClearIntervalCalls, 1);
    } finally {
      globalThis.setInterval = origSetInterval;
      globalThis.clearInterval = origClearInterval;
      resetEnergyClockForTest();
    }
  });

  it("suspends shared clock immediately on native macOS occlusion and delivers instant catch-up tick on return", () => {
    resetEnergyClockForTest();
    let intervalsCreated = 0;
    let intervalsCleared = 0;
    const origSetInterval = globalThis.setInterval;
    const origClearInterval = globalThis.clearInterval;

    (globalThis as unknown as { setInterval: typeof setInterval }).setInterval = (() => {
      intervalsCreated += 1;
      return { unref() {} } as unknown as ReturnType<typeof setInterval>;
    }) as typeof setInterval;
    (globalThis as unknown as { clearInterval: typeof clearInterval }).clearInterval = (() => {
      intervalsCleared += 1;
    }) as typeof clearInterval;

    try {
      let tickDeliveries = 0;
      const visTransitions: Array<{ hidden: boolean; focused: boolean }> = [];
      const offVis = subscribeWindowVisibility((hidden, focused) => {
        visTransitions.push({ hidden, focused });
      });
      const offTick = subscribeSecondTick(() => {
        tickDeliveries += 1;
      });

      assert.equal(isWindowEffectivelyHidden(), false);
      assert.equal(intervalsCreated, 1);
      assert.equal(getEnergyClockDiagnostics().secondTimerActive, true);

      // Native macOS occlusion (even when DOM document.hidden is false / undefined in Node).
      setNativeWindowVisibility(false, false);
      assert.equal(isWindowEffectivelyHidden(), true);
      assert.equal(getEnergyClockDiagnostics().secondTimerActive, false);
      assert.equal(intervalsCleared, 1, "occluded window must stop OS interval completely");
      assert.deepEqual(visTransitions[visTransitions.length - 1], { hidden: true, focused: false });

      // Returning to screen resumes the timer AND fires 1 immediate catch-up tick.
      setNativeWindowVisibility(true, true);
      assert.equal(isWindowEffectivelyHidden(), false);
      assert.equal(getEnergyClockDiagnostics().secondTimerActive, true);
      assert.equal(intervalsCreated, 2);
      assert.equal(tickDeliveries, 1, "returning from occlusion must deliver immediate catch-up tick");
      assert.deepEqual(visTransitions[visTransitions.length - 1], { hidden: false, focused: true });

      offTick();
      offVis();
    } finally {
      globalThis.setInterval = origSetInterval;
      globalThis.clearInterval = origClearInterval;
      resetEnergyClockForTest();
    }
  });

  it("evicts retained browserSpaces base64 previewDataUrl strings on hard memory pressure without losing tabs", () => {
    const snapshot = browserSpacesStore.get();
    try {
      const bigJpeg = `data:image/jpeg;base64,${"A".repeat(64 * 1024)}`;
      browserSpacesStore.set({
        activeSpaceId: "sp-a",
        bookmarks: [{ url: "https://pocket.example.com", title: "Example" }],
        spaces: [
          {
            id: "sp-a",
            name: "Space A",
            kind: "user",
            ownership: "user",
            activeTabId: "tab-1",
            tabs: [{ id: "tab-1", title: "Docs", url: "https://pocket.example.com/docs" }],
          },
          {
            id: "sp-b",
            name: "Space B",
            kind: "ai",
            ownership: "agent",
            activeTabId: "tab-2",
            tabs: [{ id: "tab-2", title: "Preview", url: "https://pocket.example.com/app" }],
          },
        ],
      });
      updateBrowserSpacePreview("sp-a", bigJpeg);
      updateBrowserSpacePreview("sp-b", bigJpeg);
      assert.equal(browserSpacesStore.get().spaces.filter((s) => Boolean(s.previewDataUrl)).length, 2);

      // Soft pressure preserves live previews.
      const softRes = applyMemoryPressureCacheTrim("soft");
      assert.equal(softRes.evictedBrowserPreviews, 0);
      assert.equal(browserSpacesStore.get().spaces.filter((s) => Boolean(s.previewDataUrl)).length, 2);

      // Hard pressure evicts all base64 previewDataUrls while keeping spaces, tabs, URLs, and bookmarks intact.
      const hardRes = applyMemoryPressureCacheTrim("hard");
      assert.equal(hardRes.evictedBrowserPreviews, 2);
      const after = browserSpacesStore.get();
      assert.equal(after.spaces.length, 2);
      assert.equal(after.spaces[0]?.tabs[0]?.url, "https://pocket.example.com/docs");
      assert.equal(after.spaces[1]?.tabs[0]?.url, "https://pocket.example.com/app");
      assert.equal(after.bookmarks.length, 1);
      assert.equal(after.spaces.filter((s) => Boolean(s.previewDataUrl)).length, 0);
      assert.equal(clearBrowserSpacePreviews(), 0);
    } finally {
      browserSpacesStore.set(snapshot);
    }
  });

  it("enforces static architectural guardrails: zero uncoalesced 1s UI clocks & zero 60s disk-walk power polling", () => {
    const coalescedFiles = [
      "views/AgentsView.tsx",
      "components/ChatTimeline.tsx",
      "components/SubagentNav.tsx",
      "components/InstanceRuntimePopover.tsx",
      "views/AssistantView.tsx",
      "components/PairPhoneModal.tsx",
      "components/PortalViewerModal.tsx",
      "components/SessionPortalPiP.tsx",
    ];
    for (const rel of coalescedFiles) {
      const src = readFileSync(resolve(DESKTOP_SRC, rel), "utf8");
      assert.ok(
        src.includes("subscribeSecondTick"),
        `${rel} must use coalesced subscribeSecondTick instead of an independent 1s setInterval`,
      );
      assert.doesNotMatch(
        src,
        /setInterval\(\(\) => setNow(?:Ms|Tick)?\(Date\.now\(\)\)/,
        `${rel} must not spawn an uncoalesced 1s setNow setInterval`,
      );
      assert.doesNotMatch(
        src,
        /setInterval\(\(\) => setTransportTick\(/,
        `${rel} must not spawn an uncoalesced 1s transportTick setInterval`,
      );
    }

    const layoutSrc = readFileSync(resolve(DESKTOP_SRC, "lib/layout.ts"), "utf8");
    assert.ok(layoutSrc.includes("native.getPowerState()"), "layout.ts must use zero-disk-I/O getPowerState()");
    assert.ok(layoutSrc.includes("NATIVE_POWER_STATE_EVENT"), "layout.ts must subscribe to pushed power-state events");
    assert.ok(!layoutSrc.includes("native.getResourceUsage()"), "layout.ts must NOT poll heavy getResourceUsage() every 60s");

    const shellSrc = readFileSync(resolve(DESKTOP_SRC, "shell/DesktopShell.tsx"), "utf8");
    assert.ok(
      shellSrc.includes("NATIVE_WINDOW_VISIBILITY_EVENT"),
      "DesktopShell.tsx must listen to native macOS occlusion/visibility events",
    );
    assert.equal(NATIVE_WINDOW_VISIBILITY_EVENT, "pocket:window-visibility");
    assert.equal(NATIVE_POWER_STATE_EVENT, "pocket:power-state");
  });
});
