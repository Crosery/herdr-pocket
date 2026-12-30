import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { createNativeWebviewAdapter } from "../src/lib/browserEngineAdapter.ts";
import {
  BrowserPanelHibernationRegistry,
  NATIVE_BROWSER_ACTIVE_POOL_SOFT_LIMIT,
  NATIVE_BROWSER_IDLE_HIBERNATE_MS,
  buildScrollRestoreScript,
  cleanupIdleAndExcessBrowserTabs,
  findDuplicateSpaceTab,
  findOrphanNativePanelIds,
  isBrowserPanelClosedError,
  isIsolatedHtmlPanelId,
  normalizeReusableBrowserUrl,
  planDuplicateTabCleanupIds,
  runNativeBrowserOpWithRecovery,
  browserPanelHibernation,
} from "../src/lib/browserPanelHibernation.ts";
import {
  browserSpacesStore,
  closeBrowserTab,
  createUserBrowserSpace,
  deleteBrowserSpace,
  openBrowserTab,
} from "../src/lib/browserSpaces.ts";
import { native } from "../src/lib/native.ts";

describe("B-02 / B-05 / N-01: native browser LRU hibernation, closed-panel recovery, and space governance", () => {
  test("B-05: BrowserPanelHibernationRegistry enforces soft pool cap, memory pressure, and idle TTL while preserving scroll context", () => {
    const reg = new BrowserPanelHibernationRegistry();
    const baseMs = 1_000_000;
    for (let i = 1; i <= NATIVE_BROWSER_ACTIVE_POOL_SOFT_LIMIT + 4; i += 1) {
      reg.registerOrTouch({
        id: `tab-${String(i).padStart(2, "0")}`,
        spaceId: "sp-1",
        url: `https://pocket.example.com/p/${i}`,
        title: `Page ${i}`,
        active: i === NATIVE_BROWSER_ACTIVE_POOL_SOFT_LIMIT + 4,
        pinned: i === 2,
        live: true,
        nowMs: baseMs + i * 1_000,
      });
    }
    // Isolated HTML preview panels must never be treated as normal browser tab eviction victims.
    reg.registerOrTouch({
      id: "html:1:abcdef012345",
      url: "http://pocket-local.localhost/cap/1",
      active: false,
      live: true,
      nowMs: baseMs,
    });
    reg.recordScrollContext("tab-01", 120, 840);

    // Pool cap eviction skips pinned tab-02, active last tab, and html:* preview.
    const capVictims = reg.planEvictionsForPoolCap(NATIVE_BROWSER_ACTIVE_POOL_SOFT_LIMIT);
    assert.deepEqual(capVictims, ["tab-01", "tab-03", "tab-04", "tab-05"]);

    // Hibernating tab-01 retains URL/title/scroll context for instant restore.
    reg.markHibernated("tab-01", "lru_cap");
    const restore = reg.getRestoreContext("tab-01");
    assert.deepEqual(restore, {
      id: "tab-01",
      url: "https://pocket.example.com/p/1",
      title: "Page 1",
      scrollX: 120,
      scrollY: 840,
    });
    assert.match(buildScrollRestoreScript(restore!.scrollX, restore!.scrollY), /scrollTo\(120, 840\)/);

    // Soft memory pressure keeps 2 newest hidden unpinned panels; hard pressure evicts all hidden unpinned panels.
    const softVictims = reg.planEvictionsForPressure("soft");
    assert.equal(softVictims.includes("tab-02"), false, "pinned panel must survive soft pressure");
    assert.equal(
      softVictims.includes(`tab-${String(NATIVE_BROWSER_ACTIVE_POOL_SOFT_LIMIT + 4).padStart(2, "0")}`),
      false,
      "active panel must survive soft pressure",
    );
    const hardVictims = reg.planEvictionsForPressure("hard");
    assert.equal(hardVictims.length, softVictims.length + 2);
    assert.equal(hardVictims.includes("tab-02"), false, "pinned panel must survive hard pressure");
    assert.equal(hardVictims.includes("html:1:abcdef012345"), false, "isolated HTML preview excluded");

    // Idle TTL eviction reclaims panels older than NATIVE_BROWSER_IDLE_HIBERNATE_MS only.
    const idleVictims = reg.planEvictionsForIdle(
      baseMs + 5_000 + NATIVE_BROWSER_IDLE_HIBERNATE_MS,
      NATIVE_BROWSER_IDLE_HIBERNATE_MS,
    );
    assert.deepEqual(idleVictims, ["tab-03", "tab-04", "tab-05"]);
  });

  test("B-02: createNativeWebviewAdapter catches panel-closed errors on reload/navigate/back/forward/stop and transparently reopens without unhandledrejection", async () => {
    assert.equal(isBrowserPanelClosedError(new Error("这个浏览器页面已经关闭")), true);
    assert.equal(isBrowserPanelClosedError("browser panel closed"), true);
    assert.equal(isBrowserPanelClosedError(new Error("network timeout")), false);

    const origSupported = native.browserSupported;
    const origNav = native.browserNavigate;
    const origVisible = native.browserSetVisible;
    let navCalls = 0;
    let reopened = false;
    let ensureOpenCalls = 0;
    const capturedErrors: Array<{ op: string; msg: string }> = [];

    native.browserSupported = () => true;
    native.browserNavigate = async (_id, _op) => {
      navCalls += 1;
      if (!reopened) throw new Error("这个浏览器页面已经关闭");
    };
    native.browserSetVisible = async () => {
      if (!reopened) throw new Error("这个浏览器页面已经关闭");
    };

    try {
      const adapter = createNativeWebviewAdapter("w-closed-test", {
        ensureOpen: async () => {
          ensureOpenCalls += 1;
          reopened = true;
          return true;
        },
        onNavError: (err, op) => {
          capturedErrors.push({ op, msg: err instanceof Error ? err.message : String(err) });
        },
      });

      // reload() on closed panel transparently reopens (does NOT double-reload or reject!)
      await assert.doesNotReject(() => adapter.reload());
      assert.equal(ensureOpenCalls, 1);
      assert.equal(navCalls, 1, "reopen already loads URL so reload must not issue a second reload RPC");
      assert.equal(capturedErrors.length, 0);

      // navigate() on closed panel reopens AND retries navigate with the target URL
      reopened = false;
      navCalls = 0;
      await assert.doesNotReject(() => adapter.navigate("https://pocket.example.com/docs"));
      assert.equal(ensureOpenCalls, 2);
      assert.equal(navCalls, 2, "navigate retries target URL once panel reopens");

      // stop() on closed panel is a calm no-op (zero errors, zero unnecessary reopen)
      reopened = false;
      await assert.doesNotReject(() => adapter.stop());
      assert.equal(ensureOpenCalls, 2);
      assert.equal(capturedErrors.length, 0);

      // When reopen itself fails, runNativeBrowserOpWithRecovery reports via onError and returns false instead of rejecting
      const failedOk = await runNativeBrowserOpWithRecovery({
        op: "reload",
        run: async () => {
          throw new Error("这个浏览器页面已经关闭");
        },
        ensureOpen: async () => {
          throw new Error("内置浏览器最多同时打开 24 个页面");
        },
        onError: (err, op) => capturedErrors.push({ op, msg: err instanceof Error ? err.message : String(err) }),
      });
      assert.equal(failedOk, false);
      assert.equal(capturedErrors.length, 1);
      assert.match(capturedErrors[0]!.msg, /24/);
    } finally {
      native.browserSupported = origSupported;
      native.browserNavigate = origNav;
      native.browserSetVisible = origVisible;
    }
  });

  test("N-01: browser space reuses duplicate URLs, destroys all native panels on space close, and 1-click cleanup hibernates idle + deduplicates + reaps orphans", async () => {
    assert.equal(normalizeReusableBrowserUrl("https://Pocket.Example.com/docs/?a=1"), "https://pocket.example.com/docs?a=1");
    assert.equal(normalizeReusableBrowserUrl("about:blank"), null);
    assert.equal(isIsolatedHtmlPanelId("html:1:abcdef012345"), true);
    assert.equal(isIsolatedHtmlPanelId("w-space-1"), false);

    const origSupported = native.browserSupported;
    const origClose = native.browserClose;
    const closedPanels: string[] = [];
    native.browserSupported = () => true;
    native.browserClose = async (id) => {
      closedPanels.push(id);
    };

    const prevState = browserSpacesStore.get();
    browserPanelHibernation.clear();

    try {
      const sp = createUserBrowserSpace("治理测试空间", "https://pocket.example.com/dashboard/");
      const firstTabId = sp.activeTabId;

      // Opening the same normalized URL inside the space reuses the existing tab instead of piling up duplicates.
      const reusedId = openBrowserTab(sp.id, "https://pocket.example.com/dashboard", "Dashboard");
      assert.equal(reusedId, firstTabId, "same URL in same space must reuse existing tab");
      assert.equal(browserSpacesStore.get().spaces.find((s) => s.id === sp.id)?.tabs.length, 1);

      // Distinct URLs create new tabs; explicit allowDuplicate creates duplicate for cleanup verification.
      const secondTabId = openBrowserTab(sp.id, "https://pocket.example.com/logs", "Logs");
      const dupTabId = openBrowserTab(sp.id, "https://pocket.example.com/logs/", "Logs Dup", { allowDuplicate: true });
      assert.notEqual(secondTabId, dupTabId);
      const afterOpen = browserSpacesStore.get().spaces.find((s) => s.id === sp.id)!;
      assert.equal(afterOpen.tabs.length, 3);

      // Active tab is dupTabId; planDuplicateTabCleanupIds preserves active tab and targets inactive duplicate.
      assert.deepEqual(planDuplicateTabCleanupIds(afterOpen.tabs, afterOpen.activeTabId), [secondTabId]);
      assert.equal(findDuplicateSpaceTab(afterOpen.tabs, "https://pocket.example.com/dashboard")?.id, firstTabId);

      // Track firstTabId (inactive live) and dupTabId (active live) in hibernation registry.
      browserPanelHibernation.registerOrTouch({ id: firstTabId, spaceId: sp.id, url: "https://pocket.example.com/dashboard/", active: false, live: true });
      browserPanelHibernation.registerOrTouch({ id: secondTabId, spaceId: sp.id, url: "https://pocket.example.com/logs", active: false, live: true });
      browserPanelHibernation.registerOrTouch({ id: dupTabId, spaceId: sp.id, url: "https://pocket.example.com/logs/", active: true, live: true });

      // Orphan detection excludes isolated HTML preview surfaces.
      const known = new Set([firstTabId, dupTabId]);
      assert.deepEqual(
        findOrphanNativePanelIds([firstTabId, dupTabId, "orphan-panel-9", "html:2:112233445566"], known),
        ["orphan-panel-9"],
      );

      // 1-click governance cleanup: deduplicates secondTabId, hibernates inactive firstTabId, reaps orphan-panel-9, keeps active dupTabId live.
      const summary = await cleanupIdleAndExcessBrowserTabs({
        spaceId: sp.id,
        spaces: browserSpacesStore.get().spaces,
        closeSpaceTab: (sid, tid) => closeBrowserTab(sid, tid),
        listNativePanels: async () => [
          { id: firstTabId },
          { id: dupTabId },
          { id: "orphan-panel-9" },
          { id: "html:2:112233445566" },
        ],
        closeNativePanel: async (id) => {
          closedPanels.push(id);
        },
      });
      assert.equal(summary.deduplicatedCount, 1);
      assert.equal(summary.hibernatedCount, 1);
      assert.equal(summary.orphansClosedCount, 1);
      assert.equal(summary.remainingActiveCount, 1);
      assert.equal(browserPanelHibernation.get(firstTabId)?.hibernated, true);
      assert.equal(browserPanelHibernation.get(dupTabId)?.live, true);
      assert.ok(closedPanels.includes("orphan-panel-9"));
      assert.equal(closedPanels.includes("html:2:112233445566"), false);

      // Deleting the browser space destroys ALL associated native panels and clears registry tracking.
      closedPanels.length = 0;
      deleteBrowserSpace(sp.id);
      assert.ok(closedPanels.includes(firstTabId));
      assert.ok(closedPanels.includes(dupTabId));
      assert.equal(browserPanelHibernation.get(dupTabId), undefined);
    } finally {
      native.browserSupported = origSupported;
      native.browserClose = origClose;
      browserSpacesStore.set(prevState);
      browserPanelHibernation.clear();
    }
  });

  test("B-02 / B-05 / N-01 static wiring invariants across Rust & React", () => {
    const wbSrc = readFileSync(new URL("../src/views/WorkbenchView.tsx", import.meta.url), "utf8");
    const openIdx = wbSrc.indexOf("const openNativeWithBounds");
    assert.ok(openIdx > 0);
    const openSlice = wbSrc.slice(openIdx, openIdx + 1200);
    // `opened.current = true` MUST appear AFTER `.then(() => {`, NEVER before `browserOpen`.
    const browserOpenPos = openSlice.indexOf(".browserOpen(");
    const thenPos = openSlice.indexOf(".then(");
    const openedTruePos = openSlice.indexOf("opened.current = true");
    assert.ok(browserOpenPos > 0 && thenPos > browserOpenPos && openedTruePos > thenPos, "opened.current must only become true after browserOpen resolves");
    assert.match(openSlice, /setNativeOpenError\(/, "open failure must surface structured UI error instead of silent white screen");
    assert.match(wbSrc, /<NativeBrowserOpenErrorCard/);
    assert.match(wbSrc, /<BrowserSpaceGovernanceBar/);

    const hubSrc = readFileSync(new URL("../src/components/BrowserSpacesHub.tsx", import.meta.url), "utf8");
    assert.match(hubSrc, /<BrowserSpaceGovernanceBar/);

    const htmlSrc = readFileSync(new URL("../src/components/IsolatedHtmlPreviewStage.tsx", import.meta.url), "utf8");
    assert.match(htmlSrc, /html-isolated-retry-btn/);
    assert.match(htmlSrc, /ev\.kind !== "hibernated"/);

    const browserRs = readFileSync(new URL("../src-tauri/src/browser.rs", import.meta.url), "utf8");
    assert.match(browserRs, /const MAX_PANELS:\s*usize\s*=\s*24;/, "preserve MAX_PANELS = 24 contract");
    assert.match(browserRs, /pool::prepare_open\(/);
    assert.match(browserRs, /pub fn reap_background_panels_on_pressure/);

    const resourcesRs = readFileSync(new URL("../src-tauri/src/resources.rs", import.meta.url), "utf8");
    assert.match(resourcesRs, /crate::browser::reap_background_panels_on_pressure\(/);
  });
});
