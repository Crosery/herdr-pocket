/**
 * Permanent Deterministic Regression Suite (`v0.3.46-beta.25` T-067 & T-068):
 * 1. `openEgoPage` bounded TTL validation (`EGO_PAGE_VALID_RECHECK_INTERVAL_MS` &
 *    `EGO_PAGE_TABS_RECHECK_INTERVAL_MS`) cuts per-frame serial IPC from 3 roundtrips/frame
 *    to 0 within TTL while preserving immediate re-verification on connect, TTL expiry,
 *    URL navigation, or CDP error.
 * 2. Strict ownership revocation: flipping space ownership from `"agent"` -> `"user"` or
 *    changing `taskId` stops capture immediately on re-check, runs `dispose()`, and closes pipe.
 * 3. Pre-push / immediate warm-up: `openEgoPage(..., { prewarm: true })` captures frame #1 at
 *    `EGO_PAGE_FIRST_FRAME_QUALITY` on connect before `read()` is invoked and serves the first
 *    `read()` with 0 extra roundtrip.
 * 4. `PortalManager` Ego pre-warm (`egoPageWarmup.ts`), AI Browser immediate first-frame push
 *    (`warmAiBrowserPortalFirstFrame`), and Relay screencast cadence cooldown
 *    (`shouldSyncRelayBrowserScreencast`).
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import type { Agent, PortalFramePayload, PortalStreamEvent } from "@herdr-pocket/protocol";
import {
  EGO_PAGE_FIRST_FRAME_QUALITY,
  EGO_PAGE_TABS_RECHECK_INTERVAL_MS,
  EGO_PAGE_VALID_RECHECK_INTERVAL_MS,
  openEgoPage,
} from "../src/portal/egoPage.ts";
import {
  EGO_PAGE_PREWARM_QUALITY,
  RELAY_BROWSER_SCREENCAST_SYNC_COOLDOWN_MS,
  canServePrewarmedEgoFrame,
  shouldSyncRelayBrowserScreencast,
  warmAiBrowserPortalFirstFrame,
} from "../src/portal/egoPageWarmup.ts";
import { PortalManager } from "../src/portal/index.ts";

const VALID_JPEG_B64 = "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRof";

function createFakeEgoRunner(dir: string, controlPath: string, statsPath: string): string {
  const runnerPath = join(dir, "fake-ego-runner.mjs");
  writeFileSync(
    runnerPath,
    `
import { readFileSync, writeFileSync } from "node:fs";
const controlPath = ${JSON.stringify(controlPath)};
const statsPath = ${JSON.stringify(statsPath)};
const script = process.argv[2];
const stats = { listTaskSpacesCalls: 0, tabsCalls: 0, screenshots: [], disposed: 0 };
const flushStats = () => writeFileSync(statsPath, JSON.stringify(stats), "utf8");
const readControl = () => JSON.parse(readFileSync(controlPath, "utf8"));
let disposedCalled = false;

globalThis.listTaskSpaces = async () => {
  stats.listTaskSpacesCalls += 1;
  flushStats();
  return readControl().spaces;
};

globalThis.taskSpace = async (spaceId) => ({
  id: spaceId,
  tabs: async () => {
    stats.tabsCalls += 1;
    flushStats();
    return readControl().tabs;
  },
  page: (label) => ({
    label,
    cdp: async (method, params) => {
      const ctrl = readControl();
      if (ctrl.failNextCdp && method === "Page.captureScreenshot") {
        ctrl.failNextCdp = false;
        writeFileSync(controlPath, JSON.stringify(ctrl), "utf8");
        throw new Error("Execution context was destroyed");
      }
      if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "frame-1" } } };
      if (method === "Page.createIsolatedWorld") return { executionContextId: 7 };
      if (method === "Runtime.evaluate") {
        const expr = String(params?.expression ?? "");
        if (expr.includes("dispose")) {
          if (!disposedCalled) {
            disposedCalled = true;
            stats.disposed += 1;
            flushStats();
          }
          return { result: { value: true } };
        }
        if (expr.includes("observe")) {
          return { result: { value: [1280, 720, undefined, ctrl.href ?? "https://pocket.example.com/a"] } };
        }
        return { result: { value: true } };
      }
      if (method === "Page.captureScreenshot") {
        stats.screenshots.push(Number(params?.quality ?? 0));
        flushStats();
        return { data: ${JSON.stringify(VALID_JPEG_B64)} };
      }
      throw new Error("unexpected cdp " + method);
    },
  }),
});

const fn = new Function("return (async () => {" + script + "\\n})();");
await fn();
flushStats();
`,
    "utf8",
  );
  return runnerPath;
}

describe("v0.3.46-beta.25 T-067: Ego PiP Fast First Frame, TTL Cache & Ownership Revocation", () => {
  test("1. openEgoPage caches valid() & task.tabs() within TTL, pre-warms frame #1 at fast JPEG quality, and immediately enforces ownership revocation on CDP error or TTL expiry", async (t) => {
    assert.equal(EGO_PAGE_VALID_RECHECK_INTERVAL_MS, 2_000);
    assert.equal(EGO_PAGE_TABS_RECHECK_INTERVAL_MS, 1_200);

    const dir = mkdtempSync(join(tmpdir(), "hp-b25-ego-page-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const controlPath = join(dir, "control.json");
    const statsPath = join(dir, "stats.json");
    const writeControl = (data: Record<string, unknown>) =>
      writeFileSync(controlPath, JSON.stringify(data), "utf8");
    const readStats = () =>
      JSON.parse(readFileSync(statsPath, "utf8")) as {
        listTaskSpacesCalls: number;
        tabsCalls: number;
        screenshots: number[];
        disposed: number;
      };

    writeControl({
      spaces: [{ id: 41, taskId: "task-41", ownership: "agent", createdBy: "agent" }],
      tabs: [{ label: "main", openedBy: "agent", active: true }],
      href: "https://pocket.example.com/start",
      failNextCdp: false,
    });
    const runnerPath = createFakeEgoRunner(dir, controlPath, statsPath);

    // (a) Pre-warm on connect + 4 rapid frames within TTL -> listTaskSpaces called ONCE, tabs called ONCE!
    const reader = openEgoPage(
      { spaceId: 41, taskId: "task-41", pageLabel: "main" },
      {
        prewarm: true,
        validRecheckMs: 60_000,
        tabsRecheckMs: 60_000,
        bin: process.execPath,
        buildArgs: (script) => [runnerPath, script],
      },
    );
    t.after(() => reader.stop());

    const f1 = await reader.read(70);
    assert.ok(f1, "pre-warmed first frame must resolve cleanly");
    assert.equal(f1.width, 1280);
    assert.equal(f1.height, 720);
    assert.ok(f1.data.startsWith("/9j/"));

    const f2 = await reader.read(70);
    const f3 = await reader.read(76);
    const f4 = await reader.read(80);
    assert.ok(f2 && f3 && f4, "subsequent frames must resolve cleanly");

    const after4 = readStats();
    assert.equal(after4.listTaskSpacesCalls, 1, "4 frames inside TTL must call listTaskSpaces() ONLY on connect (1x instead of 9x)");
    assert.equal(after4.tabsCalls, 1, "4 frames inside TTL must call task.tabs() ONLY once (1x instead of 4x)");
    assert.equal(after4.screenshots.length, 4);
    assert.deepEqual(
      after4.screenshots,
      [EGO_PAGE_FIRST_FRAME_QUALITY, 70, 76, 80],
      "frame #1 must use fast JPEG quality and subsequent frames must upgrade cleanly to requested quality",
    );

    // (a2) Pre-push warm-up BEFORE read() is ever called: frame #1 is captured on connect & served with 0 extra roundtrip!
    const prewarmStatsPath = join(dir, "prewarm-stats.json");
    const prewarmRunner = createFakeEgoRunner(dir, controlPath, prewarmStatsPath);
    const prewarmReader = openEgoPage(
      { spaceId: 41, taskId: "task-41", pageLabel: "main" },
      {
        prewarm: true,
        validRecheckMs: 60_000,
        tabsRecheckMs: 60_000,
        bin: process.execPath,
        buildArgs: (script) => [prewarmRunner, script],
      },
    );
    t.after(() => prewarmReader.stop());
    const readPrewarmStats = () => {
      try {
        return JSON.parse(readFileSync(prewarmStatsPath, "utf8")) as { screenshots: number[] };
      } catch {
        return { screenshots: [] };
      }
    };
    const deadline = Date.now() + 3_000;
    while (readPrewarmStats().screenshots.length < 1 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.deepEqual(
      readPrewarmStats().screenshots,
      [EGO_PAGE_FIRST_FRAME_QUALITY],
      "pipe connect must pre-push frame #1 at fast JPEG quality before read() is invoked",
    );
    const prewarmed = await prewarmReader.read(70);
    assert.ok(prewarmed?.data.startsWith("/9j/"));
    assert.equal(
      readPrewarmStats().screenshots.length,
      1,
      "first read() must consume pre-pushed frame immediately without triggering a second screenshot",
    );
    prewarmReader.stop();

    // (b) Navigation URL change immediately invalidates cache & triggers re-check; if ownership revoked, capture stops!
    writeControl({
      spaces: [{ id: 41, taskId: "task-41", ownership: "user", createdBy: "agent" }],
      tabs: [{ label: "main", openedBy: "agent", active: true }],
      href: "https://pocket.example.com/navigated",
      failNextCdp: false,
    });
    const navFrame = await reader.read(70);
    assert.equal(
      navFrame,
      null,
      "ownership handoff to user during navigation must immediately reject frame and close pipe",
    );
    const afterRevoke = readStats();
    assert.ok(afterRevoke.listTaskSpacesCalls >= 2, "navigation must force immediate listTaskSpaces() re-check");
    assert.equal(afterRevoke.disposed, 1, "isolated world pointer watcher must dispose cleanly on revocation");
    assert.equal(reader.closed, true);

    // (c) CDP error inside TTL forces immediate valid() re-check & stops immediately if taskId changed!
    writeControl({
      spaces: [{ id: 41, taskId: "task-41", ownership: "agent", createdBy: "agent" }],
      tabs: [{ label: "main", openedBy: "agent", active: true }],
      href: "https://pocket.example.com/cdp",
      failNextCdp: false,
    });
    const reader2 = openEgoPage(
      { spaceId: 41, taskId: "task-41", pageLabel: "main" },
      {
        prewarm: false,
        validRecheckMs: 60_000,
        tabsRecheckMs: 60_000,
        bin: process.execPath,
        buildArgs: (script) => [runnerPath, script],
      },
    );
    t.after(() => reader2.stop());
    assert.ok(await reader2.read(70));
    writeControl({
      spaces: [{ id: 41, taskId: "task-41-replaced", ownership: "agent", createdBy: "agent" }],
      tabs: [{ label: "main", openedBy: "agent", active: true }],
      href: "https://pocket.example.com/cdp",
      failNextCdp: true,
    });
    const afterCdpErr = await reader2.read(70);
    assert.equal(afterCdpErr, null, "CDP error with changed taskId must immediately fail ownership re-check and close");
    assert.equal(reader2.closed, true);
  });

  test("2. PortalManager Ego pre-warm broadcasts first frame immediately on open, serves fresh warm cache to captureFrame, and streams live on watcher tick #2+", async (t) => {
    const agent: Agent = {
      key: "h-b25/hc:a",
      deviceId: "h-b25",
      localId: "a",
      source: "hc",
      harness: "codex",
      isShell: false,
      status: "working",
      updatedAt: 1,
    };
    const events: PortalStreamEvent[] = [];
    let readCount = 0;
    const qualities: number[] = [];

    const mgr = new PortalManager({
      hostId: () => "h-b25",
      getAgents: () => [agent],
      getTerminals: () => new Map(),
      getFilesOptions: () => ({ extraRoots: [] }),
      getDirectInfo: () => ({ port: null, addrs: [], connectedCount: 0 }),
      hasRemoteViewers: () => true,
      onPortalEvent: (ev) => events.push(ev),
      captureDeps: { platform: "linux", hasCmd: () => false },
      queryEgoTaskSpaces: async () => [
        { id: 88, name: "Ego Fast", createdBy: "agent", ownership: "agent", taskId: "task-88" },
      ],
      openEgoPage: () => ({
        stop() {},
        async read(q) {
          readCount += 1;
          qualities.push(q);
          return { width: 1280, height: 800, data: `${VALID_JPEG_B64}-${readCount}` };
        },
      }),
    });
    t.after(() => mgr.stop());

    mgr.inspectToolCallForPortal(agent, "run_command", {
      CommandLine: 'ego-browser nodejs -e "const s = await taskSpace(88);"',
    });
    for (let i = 0; i < 40 && !events.some((e) => e.kind === "portal_frame"); i += 1) {
      await new Promise((r) => setImmediate(r));
    }
    const item = mgr.listPortals(agent.key)[0];
    assert.ok(item, "ego portal must open");
    assert.equal(item.egoSpace?.pagePreview, true);
    assert.equal(readCount, 1, "background pre-warm must trigger immediately upon ego space portal creation");
    assert.equal(qualities[0], EGO_PAGE_PREWARM_QUALITY);
    assert.ok(
      events.some((e) => e.kind === "portal_frame" && e.portalId === item.id),
      "pre-warm must broadcast frame #1 via onPortalEvent before desktop even subscribes",
    );

    // Immediate captureFrame hits warm cache with 0 extra reads!
    const cached = await mgr.captureFrame(item.id, { quality: 70 });
    assert.equal(cached.frame?.data, `${VALID_JPEG_B64}-1`);
    assert.equal(readCount, 1, "immediate captureFrame must reuse fresh warm frame");

    // Subsequent live watcher tick (`skipWarmCache: true`) reads fresh frame #2!
    const live = await mgr.captureFrame(item.id, { quality: 70, skipWarmCache: true });
    assert.equal(live.frame?.data, `${VALID_JPEG_B64}-2`);
    assert.equal(readCount, 2, "live watcher tick #2 must bypass warm cache and read fresh frame");

    assert.equal(
      canServePrewarmedEgoFrame(
        { frame: cached.frame!, quality: EGO_PAGE_PREWARM_QUALITY, at: 1_000 },
        { requestedQuality: 90, now: 1_100 },
      ),
      false,
      "high-quality upgrade above EGO_PAGE_PREWARM_SERVE_MAX_QUALITY must capture fresh frame",
    );
  });

  test("3. warmAiBrowserPortalFirstFrame pushes immediate frames & shouldSyncRelayBrowserScreencast prevents Relay ACK screencast thrashing", async () => {
    const emitted: PortalFramePayload[] = [];
    const sampleFrame: PortalFramePayload = {
      portalId: "ptl-aib-1",
      seq: 1,
      mime: "image/jpeg",
      data: VALID_JPEG_B64,
      width: 1280,
      height: 820,
      at: 100,
    };

    // Synchronous emit when session already has latestFrame
    warmAiBrowserPortalFirstFrame({
      item: { id: "ptl-aib-1", url: "https://pocket.example.com" },
      session: { getLatestFrame: () => sampleFrame },
      isCurrent: () => true,
      bindFrame: (f) => f,
      emitFrame: (f) => emitted.push(f),
      allowCaptureIfEmpty: true,
    });
    assert.equal(emitted.length, 1);

    // Async non-blocking captureOnce when no latestFrame exists yet
    let capturedQ = 0;
    warmAiBrowserPortalFirstFrame({
      item: { id: "ptl-aib-2", url: "https://pocket.example.com" },
      session: {
        getLatestFrame: () => null,
        captureOnce: async (_force, q) => {
          capturedQ = q ?? 0;
          return { ...sampleFrame, portalId: "ptl-aib-2", seq: 2 };
        },
      },
      isCurrent: () => true,
      bindFrame: (f) => f,
      emitFrame: (f) => emitted.push(f),
      allowCaptureIfEmpty: true,
    });
    await new Promise((r) => setImmediate(r));
    assert.equal(capturedQ, EGO_PAGE_PREWARM_QUALITY);
    assert.equal(emitted.length, 2);

    // Relay screencast cadence cooldown prevents per-ACK stopScreencast/startScreencast thrashing
    assert.equal(
      shouldSyncRelayBrowserScreencast({
        transport: "relay",
        abrChanged: false,
        now: 10_500,
        lastAbrChangeAt: 10_000,
        lastRelayBudgetSig: "1600:72",
        nextRelayBudgetSig: "1280:58",
      }),
      false,
      "transient Relay RTT jitter inside ABR cooldown must NOT restart screencast",
    );
    assert.equal(
      shouldSyncRelayBrowserScreencast({
        transport: "relay",
        abrChanged: false,
        now: 10_000 + RELAY_BROWSER_SCREENCAST_SYNC_COOLDOWN_MS,
        lastAbrChangeAt: 10_000,
        lastRelayBudgetSig: "1600:72",
        nextRelayBudgetSig: "1600:72",
      }),
      false,
      "unchanged Relay budget signature must NOT restart screencast",
    );
    assert.equal(
      shouldSyncRelayBrowserScreencast({
        transport: "relay",
        abrChanged: false,
        now: 10_000 + RELAY_BROWSER_SCREENCAST_SYNC_COOLDOWN_MS,
        lastAbrChangeAt: 10_000,
        lastRelayBudgetSig: "1600:72",
        nextRelayBudgetSig: "1280:58",
      }),
      true,
      "sustained Relay budget change after cooldown must update screencast config",
    );
    assert.equal(
      shouldSyncRelayBrowserScreencast({
        transport: "local",
        abrChanged: true,
        now: 10_100,
        lastAbrChangeAt: 10_000,
      }),
      true,
    );
  });
});
