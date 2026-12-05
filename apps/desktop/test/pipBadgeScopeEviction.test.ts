/**
 * Deterministic & Adversarial Regression Suite for:
 *  - Per-instance Floating AI Browser PiP scoping (`aiBrowserPip.ts`)
 *  - Portal close listener, in-flight frame resurrection guard & ACK-storm/degraded stop (`portalClient.ts`)
 *  - Synchronous Browser Hub cache eviction & stale active host detection (`browserHubEvict.ts`, `DesktopShell.tsx`)
 *  - `polledHostIds.has(hostId)` topbar badge authority & telemetry (`browserTabBadges.ts`, `ShellWork.tsx`)
 *  - Telemetry redaction (`[cookie:native]`/`[cookie:cef]` preservation vs real Cookie redaction),
 *    `targetFps` frame-cadence thresholds, and typed PiP/Cursor/Hub/Badge helpers (`browserDiagTelemetry.ts`)
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { PortalItem } from "@herdr-pocket/protocol";
import {
  matchesFloatingAgentScope,
  selectFloatingAiBrowserItems,
} from "../src/lib/aiBrowserPip.ts";
import {
  clearBrowserDiagEvents,
  formatScenarioReproReport,
  getRecentBrowserDiagEvents,
  logBadgeReconcile,
  logCursorEvent,
  logHubCacheEvict,
  logPipEvent,
  trackBrowserCookieSyncDiff,
  trackBrowserFrameCadence,
} from "../src/lib/browserDiagTelemetry.ts";
import {
  evictBrowserHubSpace,
  evictBrowserHubSpaceFromMap,
  findStaleActiveHubHosts,
} from "../src/lib/browserHubEvict.ts";
import { countBrowserTopbarSummary } from "../src/lib/browserTabBadges.ts";
import { logStore } from "../src/lib/log.ts";
import { DEMO_URL, mockApi } from "../src/lib/mock.ts";
import {
  capturePortalFrameOnce,
  ingestPortalStreamEvent,
  isPortalMarkedClosed,
  portalStore,
  registerPortalClosedListener,
  resetPortalClientStateForTest,
  subscribePortalClosed,
  subscribePortalFrames,
} from "../src/lib/portalClient.ts";
import { createStore, settingsStore } from "../src/lib/store.ts";

const DESKTOP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function makeAiPortal(overrides: Partial<PortalItem> = {}): PortalItem {
  return {
    id: "ptl-aib-ai-1",
    hostId: "host-a",
    agentKey: "host-a/hc:t113",
    kind: "browser",
    title: "AI Research",
    url: "https://docs.example.com/",
    canInteract: true,
    aiBrowserSpaceId: "ai-1",
    aiBrowserOwnership: "agentWorking",
    createdAt: 1000,
    updatedAt: 2000,
    ...overrides,
  };
}

describe("Per-instance Floating AI Browser PiP scoping (aiBrowserPip.ts)", () => {
  test("matchesFloatingAgentScope matches canonical, host/id, and bare id while strictly isolating hosts and namespaces", () => {
    // Canonical exact match
    assert.equal(matchesFloatingAgentScope("host1", "host1/hc:t1", new Set(["host1/hc:t1"])), true);
    // Cross-host same bare ID MUST NEVER collide
    assert.equal(matchesFloatingAgentScope("host1", "host1/hc:t1", new Set(["host2/hc:t1"])), false);
    assert.equal(matchesFloatingAgentScope("host1", "t1", new Set(["host2/hc:t1"])), false);
    assert.equal(matchesFloatingAgentScope("host1", "hc:t1", new Set(["host2/hc:t1"])), false);
    assert.equal(matchesFloatingAgentScope("host1", "host2/hc:t1", new Set(["host1/hc:t1"])), false);
    assert.equal(matchesFloatingAgentScope("host1", "host2/hc:t1", new Set(["host2/hc:t1"])), false);
    // Empty itemHostId + bare key cannot claim ownership of a host-qualified active key
    assert.equal(matchesFloatingAgentScope("", "t1", new Set(["host1/hc:t1"])), false);

    // Same-host normalized variants match cleanly
    assert.equal(matchesFloatingAgentScope("host1", "host1/t1", new Set(["host1/hc:t1"])), true);
    assert.equal(matchesFloatingAgentScope("host1", "host1/hc:t1", new Set(["host1/t1"])), true);
    assert.equal(matchesFloatingAgentScope("host1", "t1", new Set(["host1/hc:t1"])), true);
    assert.equal(matchesFloatingAgentScope("host1", "t1", new Set(["host1/t1"])), true);
    assert.equal(matchesFloatingAgentScope("host1", "hc:t1", new Set(["host1/hc:t1"])), true);
    assert.equal(matchesFloatingAgentScope("host1", "host1/hc:t1", new Set(["t1"])), true);
    assert.equal(matchesFloatingAgentScope("", "host1/hc:t1", new Set(["host1/hc:t1"])), true);

    // Non-hc namespace does NOT falsely match hc namespace
    assert.equal(matchesFloatingAgentScope("host1", "host1/uniflo:t1", new Set(["host1/hc:t1"])), false);
    assert.equal(matchesFloatingAgentScope("host1", "host1/uniflo:t1", new Set(["host1/uniflo:t1"])), true);

    // Empty / malformed inputs never throw or falsely match
    assert.equal(matchesFloatingAgentScope("host1", undefined, new Set(["host1/hc:t1"])), false);
    assert.equal(matchesFloatingAgentScope("host1", "   ", new Set(["host1/hc:t1"])), false);
    assert.equal(matchesFloatingAgentScope("host1", "host1/hc:", new Set(["host1/hc:"])), false);
    assert.equal(matchesFloatingAgentScope("host1", "host1/hc:t1", new Set()), false);
  });

  test("selectFloatingAiBrowserItems suppresses other-agent agentWorking portals on tab switch while keeping same-agent, split-leaf, CLI, handoff, pinned, and legacy unscoped behavior", () => {
    const agentA = makeAiPortal({
      id: "ptl-aib-ai-1",
      hostId: "host-a",
      agentKey: "host-a/hc:t113",
      aiBrowserSpaceId: "ai-1",
      aiBrowserOwnership: "agentWorking",
    });
    const agentB = makeAiPortal({
      id: "ptl-aib-ai-2",
      hostId: "host-b",
      agentKey: "host-b/hc:t1hm",
      aiBrowserSpaceId: "ai-2",
      aiBrowserOwnership: "agentWorking",
    });
    const cliUnattributed = makeAiPortal({
      id: "ptl-aib-ai-cli",
      hostId: "host-a",
      agentKey: undefined,
      aiBrowserSpaceId: "ai-cli",
      aiBrowserOwnership: "agentWorking",
    });
    const urgentHandoff = makeAiPortal({
      id: "ptl-aib-ai-auth",
      hostId: "host-c",
      agentKey: "host-c/hc:t99",
      aiBrowserSpaceId: "ai-auth",
      aiBrowserOwnership: "agentHandoff",
    });

    const portals = [agentA, agentB, cliUnattributed, urgentHandoff] as unknown as Array<Record<string, unknown>>;

    // Switching to Agent B tab suppresses Agent A's agentWorking portal and reports it in suppressedByScope
    const onAgentB = selectFloatingAiBrowserItems({
      portalItems: portals,
      activeTab: { id: "tab-b", kind: "agent", agentKey: "host-b/hc:t1hm" },
      visibleLeaves: [{ id: "leaf-b", content: { kind: "agent", agentKey: "host-b/hc:t1hm" } }],
    });
    assert.deepEqual(
      onAgentB.items.map((x) => x.id).sort(),
      ["ptl-aib-ai-2", "ptl-aib-ai-auth", "ptl-aib-ai-cli"],
    );
    assert.deepEqual(onAgentB.suppressedByScope, [
      { id: "ptl-aib-ai-1", spaceId: "ai-1", itemAgentKey: "host-a/hc:t113" },
    ]);

    // Split pane showing BOTH Agent A and Agent B leaves surfaces BOTH working portals with zero suppression
    const onSplit = selectFloatingAiBrowserItems({
      portalItems: portals,
      activeTab: { id: "tab-split", kind: "agent", agentKey: "host-b/hc:t1hm" },
      visibleLeaves: [
        { id: "leaf-a", content: { kind: "agent", agentKey: "host-a/hc:t113" } },
        { id: "leaf-b", content: { kind: "agent", agentKey: "host-b/hc:t1hm" } },
      ],
    });
    assert.equal(onSplit.items.length, 4);
    assert.equal(onSplit.suppressedByScope, undefined);

    // Explicit pinning overrides scope suppression
    const pinnedAOnB = selectFloatingAiBrowserItems({
      portalItems: portals,
      activeAgentKeys: ["host-b/hc:t1hm"],
      pinnedIds: new Set(["ptl-aib-ai-1"]),
    });
    assert.equal(pinnedAOnB.items.length, 4);
    assert.equal(pinnedAOnB.suppressedByScope, undefined);

    // Legacy caller with no agentKey on activeTab keeps backward-compatible global visibility
    const legacy = selectFloatingAiBrowserItems({
      portalItems: [agentA, agentB] as unknown as Array<Record<string, unknown>>,
      activeTab: { id: "tab-legacy", kind: "agent" },
      visibleLeaves: [],
    });
    assert.equal(legacy.items.length, 2);
    assert.equal(legacy.suppressedByScope, undefined);
  });

  test("2,000-iteration multi-host fuzz: zero cross-host leakage across identical bare terminal IDs", () => {
    let seed = 0x1337c0de;
    const rand = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 0x100000000;
    };
    const hosts = ["h0", "h1", "h2", "h3", "h4"];
    const bareIds = ["t1", "t2", "t3", "t4"];

    for (let iter = 0; iter < 2000; iter += 1) {
      const activeHost = hosts[Math.floor(rand() * hosts.length)]!;
      const activeBare = bareIds[Math.floor(rand() * bareIds.length)]!;
      const activeKey = `${activeHost}/hc:${activeBare}`;
      const portals: Array<Record<string, unknown>> = [];

      for (let i = 0; i < 6; i += 1) {
        const h = hosts[Math.floor(rand() * hosts.length)]!;
        const b = bareIds[Math.floor(rand() * bareIds.length)]!;
        const keyVariant =
          i % 3 === 0 ? `${h}/hc:${b}` : i % 3 === 1 ? `${h}/${b}` : b;
        portals.push({
          id: `ptl-aib-sp-${iter}-${i}`,
          hostId: h,
          agentKey: keyVariant,
          aiBrowserSpaceId: `sp-${iter}-${i}`,
          aiBrowserOwnership: "agentWorking",
          updatedAt: 1000 + i,
        });
      }

      const res = selectFloatingAiBrowserItems({
        portalItems: portals,
        activeTab: { id: "tab", kind: "agent", agentKey: activeKey },
      });

      for (const kept of res.items) {
        assert.equal(kept.hostId, activeHost, `cross-host leak at iter ${iter}: ${JSON.stringify(kept)} on ${activeKey}`);
        assert.equal(
          matchesFloatingAgentScope(String(kept.hostId), String(kept.agentKey), new Set([activeKey])),
          true,
        );
      }
      const suppressedCount = res.suppressedByScope?.length ?? 0;
      assert.equal(res.items.length + suppressedCount, portals.length);
    }
  });
});

describe("Portal close eviction, resurrection guard, and ACK-storm stop (portalClient.ts + browserHubEvict.ts)", () => {
  test("portal_event(closed) synchronously fires listeners, evicts Hub cache to 0, drops late frames/updates, and blocks in-flight capturePortalFrameOnce resurrection", async () => {
    resetPortalClientStateForTest();
    clearBrowserDiagEvents();
    const prevServer = settingsStore.get().server;
    settingsStore.set({ ...settingsStore.get(), server: DEMO_URL });

    const hubStore = createStore<{ spacesByHost: Record<string, Array<{ id: string; ownership: string; pages: Array<{ label: string }> }>>; updatedAt: number }>({
      spacesByHost: {
        "host-a": [{ id: "ai-1", ownership: "agentWorking", pages: [{ label: "p1" }] }],
      },
      updatedAt: 100,
    });

    const item = makeAiPortal({ id: "ptl-aib-ai-1", hostId: "host-a", aiBrowserSpaceId: "ai-1" });
    ingestPortalStreamEvent({ kind: "portal_event", action: "opened", item, at: 1000 }, "host-a");
    assert.equal(portalStore.get().itemsById["ptl-aib-ai-1"]?.aiBrowserSpaceId, "ai-1");

    const closedEvents: PortalItem[] = [];
    const unsubBad = registerPortalClosedListener(() => {
      throw new Error("isolated listener failure");
    });
    const unsubGood = subscribePortalClosed((closedItem) => {
      closedEvents.push(closedItem);
      if (closedItem.aiBrowserSpaceId && closedItem.hostId) {
        evictBrowserHubSpace(hubStore, closedItem.hostId, closedItem.aiBrowserSpaceId, {
          portalId: closedItem.id,
          reason: "portal_closed",
        });
      }
    });

    const origCall = mockApi.call;
    let frameRpcCalls = 0;
    let releaseFrame!: (res: unknown) => void;
    (mockApi as { call: typeof mockApi.call }).call = ((...args: Parameters<typeof mockApi.call>) => {
      if (args[1] === "portal.frame") {
        frameRpcCalls += 1;
        return new Promise((resolve) => {
          releaseFrame = resolve;
        }) as ReturnType<typeof mockApi.call>;
      }
      return origCall.apply(mockApi, args);
    }) as typeof mockApi.call;

    try {
      // Start an in-flight capturePortalFrameOnce BEFORE the close arrives
      const inflightFrame = capturePortalFrameOnce("host-a", "ptl-aib-ai-1");
      assert.equal(frameRpcCalls, 1);

      // Host destroys space and emits portal_event(action="closed")
      ingestPortalStreamEvent({ kind: "portal_event", action: "closed", item, at: 2000 }, "host-a");

      // Exact same tick: portal gone, closed listener fired, Hub cache evicted, topbar badge drops to 0!
      assert.equal(portalStore.get().itemsById["ptl-aib-ai-1"], undefined);
      assert.equal(isPortalMarkedClosed("host-a", "ptl-aib-ai-1"), true);
      assert.equal(closedEvents.length, 1);
      assert.equal(closedEvents[0]?.aiBrowserSpaceId, "ai-1");
      assert.deepEqual(hubStore.get().spacesByHost["host-a"], []);
      assert.equal(
        countBrowserTopbarSummary(
          Object.values(portalStore.get().itemsById) as unknown as Array<Record<string, unknown>>,
          hubStore.get().spacesByHost as unknown as Record<string, ReadonlyArray<Record<string, unknown>>>,
          [],
          [],
          { onlineHostIds: new Set(["host-a"]), polledHostIds: new Set(["host-a"]) },
        ).totalSpaces,
        0,
      );

      // Now the stale in-flight portal.frame resolves with item + frame -> MUST NOT resurrect!
      releaseFrame({
        item,
        frame: { portalId: "ptl-aib-ai-1", seq: 7, mime: "image/jpeg", data: "AA==", width: 640, height: 400, at: 2050 },
      });
      const frameRes = await inflightFrame;
      assert.equal(frameRes, null);
      assert.equal(portalStore.get().itemsById["ptl-aib-ai-1"], undefined, "in-flight portal.frame must not resurrect closed portal");
      assert.equal(portalStore.get().framesById["ptl-aib-ai-1"], undefined);

      // Subsequent capturePortalFrameOnce on already-closed portal short-circuits locally (0 extra RPCs)
      const secondCapture = await capturePortalFrameOnce("host-a", "ptl-aib-ai-1");
      assert.equal(secondCapture, null);
      assert.equal(frameRpcCalls, 1);

      // Late post-close updated/frame/heartbeat events MUST NOT resurrect closed portal
      ingestPortalStreamEvent({ kind: "portal_event", action: "updated", item, at: 2100 }, "host-a");
      ingestPortalStreamEvent(
        { kind: "portal_frame", portalId: "ptl-aib-ai-1", seq: 8, mime: "image/jpeg", data: "BB==", width: 640, height: 400, at: 2101 },
        "host-a",
      );
      ingestPortalStreamEvent({ kind: "portal_heartbeat", portalId: "ptl-aib-ai-1", fps: 15, idle: true, at: 2102 }, "host-a");
      assert.equal(portalStore.get().itemsById["ptl-aib-ai-1"], undefined);
      assert.equal(portalStore.get().framesById["ptl-aib-ai-1"], undefined);
      assert.equal(portalStore.get().heartbeatsById["ptl-aib-ai-1"], undefined);

      // Hub eviction emitted structured browser.hub.cache_evict telemetry
      assert.ok(
        getRecentBrowserDiagEvents(20).some((e) => e.kind === "hub.cache_evict" && e.data.spaceId === "ai-1"),
      );

      // Re-opening the same portal ID cleanly clears the tombstone
      ingestPortalStreamEvent({ kind: "portal_event", action: "opened", item, at: 3000 }, "host-a");
      assert.equal(isPortalMarkedClosed("host-a", "ptl-aib-ai-1"), false);
      assert.equal(portalStore.get().itemsById["ptl-aib-ai-1"]?.id, "ptl-aib-ai-1");
    } finally {
      unsubBad();
      unsubGood();
      (mockApi as { call: typeof mockApi.call }).call = origCall;
      settingsStore.set({ ...settingsStore.get(), server: prevServer });
      resetPortalClientStateForTest();
    }
  });

  test("subscribePortalFrames stops ACK RPCs immediately on portal_event(closed) and emits coalesced portal.ack.degraded on repeated timeouts", async () => {
    resetPortalClientStateForTest();
    const prevServer = settingsStore.get().server;
    settingsStore.set({ ...settingsStore.get(), server: DEMO_URL });

    const origCall = mockApi.call;
    const origSub = mockApi.subscribe;
    let emitStreamEvent: ((ev: unknown) => void) | null = null;
    let ackCalls = 0;
    let failAckWithTimeout = true;

    (mockApi as { subscribe: typeof mockApi.subscribe }).subscribe = ((_hostId, _stream, _params, onEvent, onState) => {
      emitStreamEvent = onEvent;
      onState?.({ kind: "live" });
      return () => {
        emitStreamEvent = null;
      };
    }) as typeof mockApi.subscribe;

    (mockApi as { call: typeof mockApi.call }).call = ((...args: Parameters<typeof mockApi.call>) => {
      if (args[1] === "portal.frame") {
        return Promise.resolve({ frame: null }) as ReturnType<typeof mockApi.call>;
      }
      if (args[1] === "portal.input") {
        ackCalls += 1;
        if (failAckWithTimeout) {
          const err = Object.assign(new Error("电脑端没有及时回应"), { code: "timeout" });
          return Promise.reject(err) as ReturnType<typeof mockApi.call>;
        }
        return Promise.resolve({}) as ReturnType<typeof mockApi.call>;
      }
      return origCall.apply(mockApi, args);
    }) as typeof mockApi.call;

    const item = makeAiPortal({ id: "ptl-aib-ack", hostId: "host-a", aiBrowserSpaceId: "ai-ack" });
    ingestPortalStreamEvent({ kind: "portal_event", action: "opened", item, at: 1000 }, "host-a");
    logStore.set({ entries: [] });

    const stop = subscribePortalFrames("host-a", "ptl-aib-ack", { fps: 15, maxWidth: 640, quality: 55 });
    try {
      assert.ok(emitStreamEvent, "mock stream subscriber must be attached");
      // Emit 2 frames with seq jump >= 2 so flushAck triggers immediately and hits timeout twice
      emitStreamEvent!({ kind: "portal_frame", portalId: "ptl-aib-ack", seq: 2, mime: "image/jpeg", data: "AA==", width: 640, height: 400, at: 1010 });
      await new Promise((r) => setTimeout(r, 10));
      emitStreamEvent!({ kind: "portal_frame", portalId: "ptl-aib-ack", seq: 4, mime: "image/jpeg", data: "BB==", width: 640, height: 400, at: 1020 });
      await new Promise((r) => setTimeout(r, 15));

      const degradedLogs = logStore.get().entries.filter((e) => e.scope === "portal" && e.msg === "portal.ack.degraded");
      assert.equal(degradedLogs.length, 1, "repeated ACK timeouts must emit coalesced portal.ack.degraded warning");
      const callsBeforeClose = ackCalls;
      assert.ok(callsBeforeClose >= 2);

      // Close arrives on stream -> ACK loop MUST halt permanently (0 post-close portal.input RPCs)
      failAckWithTimeout = false;
      emitStreamEvent!({ kind: "portal_event", action: "closed", item, at: 1050 });
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(ackCalls, callsBeforeClose, "zero post-close portal.input ack RPCs allowed after portal_event(closed)");
      assert.equal(isPortalMarkedClosed("host-a", "ptl-aib-ack"), true);
    } finally {
      stop();
      (mockApi as { call: typeof mockApi.call }).call = origCall;
      (mockApi as { subscribe: typeof mockApi.subscribe }).subscribe = origSub;
      settingsStore.set({ ...settingsStore.get(), server: prevServer });
      resetPortalClientStateForTest();
    }
  });

  test("evictBrowserHubSpaceFromMap & findStaleActiveHubHosts handle 500-cycle churn cleanly", () => {
    let map: Record<string, Array<{ id: string; ownership?: string }>> = {};
    for (let i = 0; i < 500; i += 1) {
      const spId = `ai-${i}`;
      map = { ...map, "host-a": [...(map["host-a"] ?? []), { id: spId, ownership: "agentWorking" }] };
      const res = evictBrowserHubSpaceFromMap(map, "host-a", spId);
      assert.equal(res.existed, true);
      map = res.next;
    }
    assert.deepEqual(map["host-a"], []);

    // Stale active host detection ignores offline hosts, deleted keys, and calm user spaces
    const stale = findStaleActiveHubHosts(
      {
        "host-a": [{ id: "ai-stale", ownership: "agentWorking" }],
        "host-b": [{ id: "ai-live", ownership: "agentHandoff" }],
        "host-c": [{ id: "usr-1", ownership: "user" }],
        "host-off": [{ id: "ai-off", ownership: "agentHandoff" }],
        "host-del": [{ id: "ai-del", ownership: "agentWorking" }],
      },
      new Set(["host-b:ai-live"]),
      new Set(["host-a", "host-b", "host-c", "host-del"]),
      new Set(["host-del:ai-del"]),
    );
    assert.deepEqual(stale, ["host-a"]);
  });
});

describe("Topbar polledHostIds fix & Browser Diagnostic Telemetry fixes", () => {
  test("countBrowserTopbarSummary checks polledHostIds.has(hostId): allows brand-new unpolled host live portal while blocking zombie on polled host", () => {
    const summary = countBrowserTopbarSummary(
      [
        // Zombie on polled host-a (absent from hubSpacesByHost["host-a"]) -> MUST be excluded
        { id: "ptl-z", hostId: "host-a", aiBrowserSpaceId: "ai-zombie", aiBrowserOwnership: "agentWorking" },
        // Genuine live portal on unpolled host-new (not in polledHostIds AND not in hubSpacesByHost) -> MUST be counted
        { id: "ptl-new", hostId: "host-new", aiBrowserSpaceId: "ai-fresh", aiBrowserOwnership: "agentWorking", aiBrowserPages: [{ label: "p1", active: true }] },
      ],
      { "host-a": [] },
      [],
      [],
      {
        onlineHostIds: new Set(["host-a", "host-new"]),
        polledHostIds: new Set(["host-a"]),
      },
    );
    assert.deepEqual(summary, { totalSpaces: 1, totalPages: 1, running: 1, handoff: 0 });
  });

  test("browserDiagTelemetry preserves [cookie:native]/[cookie:cef] tags while redacting real cookies/smuggled secrets, honors targetFps, and exposes typed helpers", () => {
    clearBrowserDiagEvents();
    logStore.set({ entries: [] });

    trackBrowserCookieSyncDiff({
      target: "native",
      status: "synced",
      changed: 3,
      unchanged: 120,
      chunks: 1,
      durationMs: 14,
    });
    trackBrowserCookieSyncDiff({
      target: "cef",
      status: "unchanged",
      changed: 0,
      unchanged: 80,
      chunks: 0,
      durationMs: 4,
    });

    const cookieEvents = getRecentBrowserDiagEvents(10).filter((e) => e.kind === "cookie.diff");
    assert.equal(cookieEvents.length, 2);
    assert.match(cookieEvents[0]!.summary, /^\[cookie:native\] synced \(changed=3, unchanged=120, chunks=1, 14ms\)$/);
    assert.match(cookieEvents[1]!.summary, /^\[cookie:cef\] unchanged \(changed=0, unchanged=80, chunks=0, 4ms\)$/);

    // LogStore entry MUST NOT be truncated to "[cookie:***" either
    const cookieLogs = logStore.get().entries.filter((e) => e.scope === "browser.cookie.diff");
    assert.equal(cookieLogs.length, 2);
    assert.equal(cookieLogs[0]!.msg.includes("[cookie:***"), false);
    assert.match(cookieLogs[0]!.msg, /changed=3, unchanged=120/);

    // Real Cookie headers and adversarial [cookie:SECRET] smuggling MUST still be redacted
    logPipEvent({
      event: "action",
      spaceId: "ai-1",
      action: "takeover",
      detail: "[cookie:native] Cookie: SESSIONID=super-secret-value; [cookie:SESSIONID=smuggled-secret]",
    });
    const report = formatScenarioReproReport({ engine: "cdp" });
    assert.ok(report.includes("[cookie:native]"), "diagnostic [cookie:native] tag must survive repro report");
    assert.equal(report.includes("super-secret-value"), false, "real Cookie header secret must be redacted");
    assert.equal(report.includes("smuggled-secret"), false, "smuggled [cookie:...] secret must be redacted");

    // targetFps: 15fps PiP on 120Hz monitor does NOT spam warn for healthy cadence, but warns on collapse
    clearBrowserDiagEvents();
    trackBrowserFrameCadence({
      engine: "cdp",
      fpsAvg: 14.6,
      frameP95Ms: 82,
      frameMaxMs: 145,
      displayHz: 120,
      droppedFrames: 0,
      sampleCount: 30,
      targetFps: 15,
    });
    trackBrowserFrameCadence({
      engine: "cdp",
      fpsAvg: 4.2,
      frameP95Ms: 280,
      frameMaxMs: 430,
      displayHz: 120,
      droppedFrames: 12,
      sampleCount: 20,
      targetFps: 15,
    });
    const cadence = getRecentBrowserDiagEvents(10).filter((e) => e.kind === "frame.cadence");
    assert.equal(cadence.length, 2);
    assert.equal(cadence[0]!.level, "info", "healthy 15fps PiP stream must log info, not warn");
    assert.equal(cadence[1]!.level, "warn", "collapsed 4.2fps PiP stream must still log warn");

    // New typed helpers: logPipEvent, logCursorEvent (coalesced move + warn invariant_violation), logHubCacheEvict, deduplicated logBadgeReconcile
    clearBrowserDiagEvents();
    logPipEvent({ event: "show", spaceId: "ai-1", ownership: "agentWorking", docked: true });
    logPipEvent({ event: "scope_mismatch", spaceId: "ai-1", itemAgentKey: "h1/hc:a1", activeAgentKeys: ["h2/hc:a2"], suppressedCount: 1 });
    logPipEvent({ event: "hide", spaceId: "ai-1", reason: "scope_mismatch" });
    logCursorEvent({ event: "appear", surface: "pip", spaceId: "ai-1", op: "click", x: 100, y: 200 });
    logCursorEvent({ event: "move", surface: "pip", spaceId: "ai-1", x: 110, y: 210 });
    logCursorEvent({ event: "move", surface: "pip", spaceId: "ai-1", x: 120, y: 220 }); // coalesced within 250ms
    logCursorEvent({ event: "click_burst", surface: "full", spaceId: "ai-1", count: 3 });
    logCursorEvent({ event: "clear", surface: "hub", spaceId: "ai-1", reason: "takeover" });
    logCursorEvent({ event: "invariant_violation", surface: "pip", spaceId: "ai-1", reason: "cursor visible in user mode" });
    logHubCacheEvict({ hostId: "h1", spaceId: "ai-1", portalId: "ptl-aib-ai-1", reason: "portal_closed", existedInCache: true, remainingHostSpaces: 0 });
    logBadgeReconcile({ totalSpaces: 1, running: 1, handoff: 0, portalSpaces: 1, hubCachedSpaces: 1, nativeSpaces: 0 });
    logBadgeReconcile({ totalSpaces: 1, running: 1, handoff: 0, portalSpaces: 1, hubCachedSpaces: 1, nativeSpaces: 0 }); // deduplicated
    logBadgeReconcile({ totalSpaces: 0, running: 0, handoff: 0, portalSpaces: 0, hubCachedSpaces: 0, nativeSpaces: 0 });

    const all = getRecentBrowserDiagEvents(40);
    assert.ok(all.some((e) => e.kind === "pip.show"));
    assert.ok(all.some((e) => e.kind === "pip.scope_mismatch"));
    assert.ok(all.some((e) => e.kind === "pip.hide"));
    assert.equal(all.filter((e) => e.kind === "cursor.move").length, 1, "rapid cursor.move burst should coalesce");
    assert.equal(all.find((e) => e.kind === "cursor.invariant_violation")?.level, "warn");
    assert.ok(all.some((e) => e.kind === "hub.cache_evict"));
    assert.equal(all.filter((e) => e.kind === "badge.reconcile").length, 2, "identical consecutive badge reconcile snapshots must deduplicate");
  });

  test("DesktopShell and ShellWork source wiring guardrails stay intact", () => {
    const desktopShellSrc = readFileSync(path.join(DESKTOP_ROOT, "src/shell/DesktopShell.tsx"), "utf8");
    const shellWorkSrc = readFileSync(path.join(DESKTOP_ROOT, "src/shell/ShellWork.tsx"), "utf8");
    assert.match(desktopShellSrc, /\bsubscribePortalClosed\b/);
    assert.match(desktopShellSrc, /\bevictBrowserHubSpace\b/);
    assert.match(desktopShellSrc, /\bfindStaleActiveHubHosts\b/);
    assert.equal(desktopShellSrc.includes("openAiBrowserTab("), false);
    assert.match(shellWorkSrc, /\blogBadgeReconcile\b/);
  });
});
