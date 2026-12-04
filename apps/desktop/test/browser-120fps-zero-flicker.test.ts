import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  displayRefreshRateStore,
  formatNativeEngineBadge,
  formatNativeEngineTitle,
  quantizeRefreshRateHz,
  resetDisplayRefreshRateForTest,
} from "../src/lib/displayRefreshRate.ts";
import {
  createAutoCookieSyncController,
  DEFAULT_AUTO_COOKIE_THROTTLE_MS,
  isAutoCookieUserActive,
  markAutoCookieUserActivity,
  resetAutoCookieUserActivityForTest,
} from "../src/lib/autoCookieSync.ts";
import {
  clearBrowserDiagEvents,
  getRecentBrowserDiagEvents,
  trackBrowserActBreakdown,
  trackBrowserBlankStage,
  trackBrowserCookieSyncDiff,
  trackBrowserEngineSelection,
  trackBrowserFrameCadence,
  trackBrowserThumbQuality,
} from "../src/lib/browserDiagTelemetry.ts";
import {
  clearPreviewQualityCacheForTest,
  getCachedPreviewQuality,
  setCachedPreviewQuality,
} from "../src/lib/browserSpaces.ts";
import {
  closeBrowserHub,
  openBrowserHub,
  resetBrowserHubDismissGuardForTest,
  shellStore,
  toggleBrowserHub,
} from "../src/shell/shellStore.ts";

const DESKTOP_ROOT = resolve(import.meta.dirname, "..");

test("displayRefreshRate quantizes real ProMotion/monitor rates and formats dynamic native badges while keeping 60Hz SSR default", () => {
  resetDisplayRefreshRateForTest();
  assert.equal(displayRefreshRateStore.get().hz, 60);
  assert.equal(formatNativeEngineBadge(displayRefreshRateStore.get().hz), "原生 60fps");

  assert.equal(quantizeRefreshRateHz(59.94), 60);
  assert.equal(quantizeRefreshRateHz(74.97), 75);
  assert.equal(quantizeRefreshRateHz(90.2), 90);
  assert.equal(quantizeRefreshRateHz(119.88), 120);
  assert.equal(quantizeRefreshRateHz(143.9), 144);
  assert.equal(quantizeRefreshRateHz(240), 240);
  assert.equal(quantizeRefreshRateHz(0), 60);
  assert.equal(quantizeRefreshRateHz(-12), 60);
  assert.equal(quantizeRefreshRateHz(Number.NaN), 60);
  assert.equal(quantizeRefreshRateHz(999), 240);

  assert.equal(formatNativeEngineBadge(75), "原生 75fps");
  assert.equal(formatNativeEngineBadge(120), "原生 120fps");
  assert.match(formatNativeEngineTitle(120), /120fps/);
});

test("autoCookieSync prevents WAL-tick focus storms, persists unchanged WAL fingerprint, and defers during active typing", async () => {
  resetAutoCookieUserActivityForTest();
  assert.ok(DEFAULT_AUTO_COOKIE_THROTTLE_MS >= 4 * 60_000, "default focus throttle must prevent minute-by-minute storms");

  let fakeNow = 1_800_000_000_000;
  let walTick = 1;
  let runCalls = 0;
  let returnUnchanged = false;
  const mem = new Map<string, string>();

  const ctrl = createAutoCookieSyncController({
    now: () => fakeNow,
    storage: {
      getItem: (k) => mem.get(k) ?? null,
      setItem: (k, v) => void mem.set(k, v),
    },
    getConfig: () => ({
      cookieImport: "ask",
      autoImportCookies: true,
      autoImportSource: "auto",
    }),
    isUserActive: () => isAutoCookieUserActive(3500, fakeNow),
    backend: {
      async getSourceFingerprint() {
        return {
          sourceId: "chrome:Default",
          label: "Google Chrome",
          fingerprint: `1048576:100|${4096 * walTick}:${walTick * 1000}|0:0`,
          updatedAtMs: fakeNow,
        };
      },
      async runAutoSync() {
        runCalls += 1;
        if (returnUnchanged) {
          return {
            status: "unchanged",
            sourceId: "chrome:Default",
            sourceLabel: "Google Chrome",
            fingerprint: `1048576:100|${4096 * walTick}:${walTick * 1000}|0:0`,
            imported: 0,
            unchanged: 2435,
            domains: 791,
            chunks: 0,
            durationMs: 4,
          };
        }
        return {
          status: "synced",
          sourceId: "chrome:Default",
          sourceLabel: "Google Chrome",
          fingerprint: `1048576:100|${4096 * walTick}:${walTick * 1000}|0:0`,
          imported: 2435,
          domains: 791,
          skipped: 416,
          chunks: 77,
          durationMs: 42,
        };
      },
    },
  });

  // 1. Startup sync runs once.
  const first = await ctrl.syncTarget({ target: "native", isLocalHost: true, trigger: "startup", reloadPanels: false });
  assert.equal(first.status, "synced");
  assert.equal(runCalls, 1);

  // 2. 4 focus events spaced 65s apart while Chrome WAL ticks -> throttled cleanly under default cooldown!
  for (let i = 0; i < 4; i += 1) {
    walTick += 1;
    fakeNow += 65_000;
    const res = await ctrl.syncTarget({ target: "native", isLocalHost: true, trigger: "focus", reloadPanels: false });
    assert.equal(res.status, "throttled");
  }
  assert.equal(runCalls, 1, "WAL-ticking focus bursts within 4.3 min must incur 0 extra syncs");

  // 3. Advance past default throttle while user is actively typing -> deferred with 0 IPC calls!
  fakeNow += 60_000;
  markAutoCookieUserActivity(fakeNow - 500);
  const duringTyping = await ctrl.syncTarget({ target: "native", isLocalHost: true, trigger: "focus", reloadPanels: false });
  assert.equal(duringTyping.status, "throttled");
  assert.equal(runCalls, 1);

  // 4. After quiet period (4s idle), Rust content-diff returns "unchanged" -> persists NEW WAL fingerprint!
  fakeNow += 4_500;
  returnUnchanged = true;
  const walNoop = await ctrl.syncTarget({ target: "native", isLocalHost: true, trigger: "focus", reloadPanels: false });
  assert.equal(walNoop.status, "unchanged");
  assert.equal(walNoop.unchanged, 2435);
  assert.equal(walNoop.chunks, 0);
  assert.equal(runCalls, 2);

  // 5. Next focus past throttle with the SAME WAL fingerprint short-circuits at stat layer (0 runAutoSync calls!).
  fakeNow += DEFAULT_AUTO_COOKIE_THROTTLE_MS + 10_000;
  const statSkip = await ctrl.syncTarget({ target: "native", isLocalHost: true, trigger: "focus", reloadPanels: false });
  assert.equal(statSkip.status, "unchanged");
  assert.equal(runCalls, 2, "persisted unchanged WAL fingerprint must prevent repeat backend decrypt calls");
});

test("BrowserSpacesHub toggle stays closed after Radix outside-pointerdown close (no 6-click re-open bounce)", () => {
  resetBrowserHubDismissGuardForTest();
  closeBrowserHub();
  resetBrowserHubDismissGuardForTest();

  openBrowserHub();
  assert.equal(shellStore.get().browserHubOpen, true);

  // Exact sequence when user clicks topbar 浏览器 button while Hub is open:
  // pointerdown dismisses PocketModal -> closeBrowserHub(), then click fires toggleBrowserHub().
  closeBrowserHub();
  toggleBrowserHub();
  assert.equal(shellStore.get().browserHubOpen, false, "trailing click after dismiss must NOT re-open Hub");

  // Next deliberate click opens cleanly, and explicit toggle closes cleanly.
  toggleBrowserHub();
  assert.equal(shellStore.get().browserHubOpen, true);
  toggleBrowserHub();
  assert.equal(shellStore.get().browserHubOpen, false);
});

test("preview quality cache bounds memory at 64 entries and trackBrowserThumbQuality deduplicates identical verdicts", () => {
  clearPreviewQualityCacheForTest();
  clearBrowserDiagEvents();

  for (let i = 0; i < 200; i += 1) {
    const url = `data:image/jpeg;base64,${"A".repeat(80)}_${i}_${"Z".repeat(40)}`;
    setCachedPreviewQuality(url, {
      valid: i % 5 !== 0,
      width: 320,
      height: 180,
      maxChannelStd: 22.5,
      dominantRatio: 0.4,
    });
  }
  const latestUrl = `data:image/jpeg;base64,${"A".repeat(80)}_199_${"Z".repeat(40)}`;
  const evictedUrl = `data:image/jpeg;base64,${"A".repeat(80)}_0_${"Z".repeat(40)}`;
  assert.equal(getCachedPreviewQuality(latestUrl)?.valid, true);
  assert.equal(getCachedPreviewQuality(evictedUrl), null, "LRU cache must evict entries beyond 64");

  const sample = {
    spaceId: "bs-dedup-test",
    width: 320,
    height: 183,
    maxChannelStd: 12.4,
    dominantRatio: 0.88,
    accepted: true,
  };
  for (let i = 0; i < 20; i += 1) {
    trackBrowserThumbQuality(sample);
  }
  const sameEvents = getRecentBrowserDiagEvents(80).filter(
    (e) => e.kind === "thumb.quality" && e.data.spaceId === "bs-dedup-test",
  );
  assert.equal(sameEvents.length, 1, "20 identical thumbnail samples must emit only 1 telemetry event");

  // Changed verdict must still emit immediately.
  trackBrowserThumbQuality({ ...sample, accepted: false, reason: "solid_frame", maxChannelStd: 0.1, dominantRatio: 0.99 });
  const afterChange = getRecentBrowserDiagEvents(80).filter(
    (e) => e.kind === "thumb.quality" && e.data.spaceId === "bs-dedup-test",
  );
  assert.equal(afterChange.length, 2);
  assert.equal(afterChange[1]!.level, "warn");
});

test("new structured browser telemetry tracks blank stage, frame cadence, engine select, act timing, cookie diff and redacts secrets", () => {
  clearBrowserDiagEvents();

  trackBrowserBlankStage({
    engine: "cdp",
    spaceId: "sp-1",
    portalId: "ptl-aib-sp-1",
    blankMs: 740,
    recovered: true,
    reason: "https://example.com?token=SUPER_SECRET_123",
  });
  trackBrowserFrameCadence({
    engine: "cdp",
    fpsAvg: 118.4,
    frameP95Ms: 8.9,
    frameMaxMs: 14.2,
    displayHz: 120,
    droppedFrames: 0,
    sampleCount: 120,
  });
  trackBrowserEngineSelection({
    engine: "cdp",
    reason: "local-system-chrome-codecs",
    spaceId: "sp-1",
    proprietaryCodecs: false,
    displayHz: 120,
  });
  trackBrowserActBreakdown({
    engine: "cdp",
    op: "navigate",
    ms: 14,
    ok: true,
    fastOpen: true,
    direct: true,
    spaceId: "sp-1",
  });
  trackBrowserCookieSyncDiff({
    target: "native",
    status: "unchanged",
    changed: 0,
    unchanged: 2435,
    chunks: 0,
    durationMs: 3,
  });

  const events = getRecentBrowserDiagEvents(20);
  const byKind = new Map(events.map((e) => [e.kind, e]));
  assert.equal(byKind.get("blank.stage")?.level, "warn");
  assert.doesNotMatch(JSON.stringify(byKind.get("blank.stage")), /SUPER_SECRET_123/);
  assert.equal(byKind.get("frame.cadence")?.level, "info");
  assert.equal(byKind.get("engine.select")?.level, "info");
  assert.equal(byKind.get("act.timing")?.level, "info");
  assert.equal(byKind.get("cookie.diff")?.level, "info");
});

test("native 120Hz WebView policy, dynamic Hz badge, zero-blur Hub overlay, and stable AI subtabs guardrails hold", () => {
  const browserRs = readFileSync(resolve(DESKTOP_ROOT, "src-tauri/src/browser.rs"), "utf8");
  const workbenchTsx = readFileSync(resolve(DESKTOP_ROOT, "src/views/WorkbenchView.tsx"), "utf8");
  const hubCss = readFileSync(resolve(DESKTOP_ROOT, "src/styles/browser-hub.css"), "utf8");
  const aibTsx = readFileSync(resolve(DESKTOP_ROOT, "src/components/AiBrowserTabPane.tsx"), "utf8");

  assert.match(browserRs, /apply_wkwebview_frame_rate_policy|PreferPageRenderingUpdatesNear60FPSEnabled/);
  assert.match(browserRs, /setUnderPageBackgroundColor|underPageBackgroundColor/i);
  assert.doesNotMatch(workbenchTsx, /engineLabel=\{[^}]*"原生 60fps"/);
  assert.match(workbenchTsx, /formatNativeEngineBadge\(displayHz\)/);
  assert.doesNotMatch(hubCss, /\.pk-overlay\.bhub-overlay\s*\{[^}]*backdrop-filter\s*:/s);
  assert.match(aibTsx, /const showMultiTabs\s*=\s*pages\.length\s*>=\s*1;/);
});
