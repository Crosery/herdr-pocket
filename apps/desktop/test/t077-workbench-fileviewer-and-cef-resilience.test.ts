/**
 * Permanent regression suite for Desktop Workbench & CEF Browser P0/P1 resilience fixes:
 * 1. [P0] FileViewer reload guard (`shouldSkipFileViewerReset`) preserving unsaved edits after
 *    retry (`retryRev >= 1`) and transport/stream URL churn on the same file.
 * 2. [P1] Shared subagent session stream controller (`createSubagentSessionStreamController`)
 *    backfilling missed events across sub-3s reconnect flaps and atomically handling
 *    `session_replace` & `session_cleared` with epoch fencing against late RPCs.
 * 3. [P1] Guarded CEF resize (`scheduleGuardedCefResize`) preventing late `cefTabResize`
 *    promises from resurrecting closed or switched CEF tabs.
 * 4. [P1] Typed CEF navigation outcome (`executeCefNavigate`) surfacing failures to
 *    `loadFailure` / exponential backoff retry while never incrementing `navSeq` on error.
 * 5. [P1] Standalone local CEF actions (`runBrowserScreenshotAction`,
 *    `runOpenExternalBrowserLinkAction`, `runDeleteBrowserSpaceAction`) routing via
 *    `cefTabFramePng` / `openExternalUrl` and skipping bogus hostd `finish` RPCs when
 *    no hostd `space || portalItem` exists.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ConvEvent, SubSession } from "@herdr-pocket/protocol";
import { assertProperty, makeGen } from "../../../tests/_pbt.ts";
import { classifyBrowserLoadFailure, nextLoadRetryDelayMs } from "../src/lib/browserUx.ts";
import type { CefTabSummary } from "../src/lib/bridge.ts";
import {
  executeCefNavigate,
  runBrowserScreenshotAction,
  runDeleteBrowserSpaceAction,
  runOpenExternalBrowserLinkAction,
  scheduleGuardedCefResize,
} from "../src/lib/cefTabActions.ts";
import { shouldSkipFileViewerReset, type LoadedFileInfo } from "../src/lib/fileViewerGuard.ts";
import {
  createSubagentSessionStreamController,
  type SubagentStreamFrame,
  type SubagentStreamState,
} from "../src/lib/useSubagentSessionStream.ts";

function makeConvEvent(id: string, text: string, pos: number, ts: number): ConvEvent {
  return {
    id,
    kind: "assistant",
    text,
    pos,
    ts,
  } as ConvEvent;
}

function makeCefTab(tabId: string, url = "http://127.0.0.1:4173/"): CefTabSummary {
  return {
    tabId,
    spaceId: tabId,
    url,
    title: "Local App",
    canGoBack: false,
    canGoForward: false,
    loading: false,
    width: 1200,
    height: 760,
    windowed: false,
    shmPath: `/tmp/cef-${tabId}.shm`,
  } as CefTabSummary;
}

function createDeferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("P0 #1: FileViewer reload guard preserves unsaved edits across retries and transport updates", () => {
  test("does not disable reload guard once retryRev >= 1 and blocks wiping active edits on streamUrl changes", () => {
    const loadedAfterRetry: LoadedFileInfo = {
      agentKey: "host-1/hc:a1",
      reqPath: "src/app.ts",
      resolvedPath: "/workspace/demo/src/app.ts",
      streamUrl: "http://127.0.0.1:9001/file",
      retryRev: 1,
    };

    // Same file after first retry (retryRev === 1): must skip reset even when not editing
    assert.equal(
      shouldSkipFileViewerReset({
        prev: loadedAfterRetry,
        agentKey: "host-1/hc:a1",
        tabPath: "src/app.ts",
        streamUrl: "http://127.0.0.1:9001/file",
        retryRev: 1,
        hasData: true,
        isEditing: false,
      }),
      true,
    );

    // Same file matched via resolvedPath after retry
    assert.equal(
      shouldSkipFileViewerReset({
        prev: loadedAfterRetry,
        agentKey: "host-1/hc:a1",
        tabPath: "/workspace/demo/src/app.ts",
        streamUrl: "http://127.0.0.1:9001/file",
        retryRev: 1,
        hasData: true,
        isEditing: false,
      }),
      true,
    );

    // Active editing on same (agentKey, path, retryRev): NEVER wipe draft even when localStreamUrl changes
    assert.equal(
      shouldSkipFileViewerReset({
        prev: loadedAfterRetry,
        agentKey: "host-1/hc:a1",
        tabPath: "src/app.ts",
        streamUrl: "http://127.0.0.1:9002/file-reconnected",
        retryRev: 1,
        hasData: true,
        isEditing: true,
      }),
      true,
    );

    // Explicit manual retry increments retryRev (1 -> 2): must allow reload
    assert.equal(
      shouldSkipFileViewerReset({
        prev: loadedAfterRetry,
        agentKey: "host-1/hc:a1",
        tabPath: "src/app.ts",
        streamUrl: "http://127.0.0.1:9001/file",
        retryRev: 2,
        hasData: true,
        isEditing: true,
      }),
      false,
    );

    // Switching to another file or another agent must allow reset
    assert.equal(
      shouldSkipFileViewerReset({
        prev: loadedAfterRetry,
        agentKey: "host-1/hc:a1",
        tabPath: "src/other.ts",
        streamUrl: "http://127.0.0.1:9001/file",
        retryRev: 1,
        hasData: true,
        isEditing: true,
      }),
      false,
    );
    assert.equal(
      shouldSkipFileViewerReset({
        prev: loadedAfterRetry,
        agentKey: "host-1/hc:a2",
        tabPath: "src/app.ts",
        streamUrl: "http://127.0.0.1:9001/file",
        retryRev: 1,
        hasData: true,
        isEditing: true,
      }),
      false,
    );
  });

  test("PBT: shouldSkipFileViewerReset invariants hold across retry revisions, paths, and editing states", () => {
    const gen = makeGen((rng) => ({
      value: {
        prevRetry: rng.int(0, 5),
        curRetry: rng.int(0, 5),
        sameAgent: rng.bool(),
        pathMatch: rng.pick(["req", "resolved", "none"] as const),
        sameStream: rng.bool(),
        hasData: rng.bool(),
        isEditing: rng.bool(),
      },
      children: () => [],
    }));
    assertProperty(
      gen,
      ({ prevRetry, curRetry, sameAgent, pathMatch, sameStream, hasData, isEditing }) => {
        const prev: LoadedFileInfo = {
          agentKey: "a1",
          reqPath: "src/demo.ts",
          resolvedPath: "/workspace/demo/src/demo.ts",
          streamUrl: "http://127.0.0.1:1/a",
          retryRev: prevRetry,
        };
        const tabPath =
          pathMatch === "req"
            ? prev.reqPath
            : pathMatch === "resolved"
              ? prev.resolvedPath!
              : "src/different.ts";
        const skip = shouldSkipFileViewerReset({
          prev,
          agentKey: sameAgent ? "a1" : "a2",
          tabPath,
          streamUrl: sameStream ? prev.streamUrl : "http://127.0.0.1:1/b",
          retryRev: curRetry,
          hasData,
          isEditing,
        });
        const sameIdentity = sameAgent && prevRetry === curRetry && pathMatch !== "none";
        const expected = sameIdentity && (isEditing || (sameStream && hasData));
        assert.equal(skip, expected);
      },
      { name: "file-viewer-reload-guard-pbt", runs: 300 },
    );
  });
});

describe("P1 #2: Subagent session stream controller reconnect backfill & session_replace / session_cleared", () => {
  test("backfills missed events immediately on sub-3s disconnect->reconnect flap without waiting on fallback poll", async () => {
    let events: ConvEvent[] = [];
    let cached: ConvEvent[] | null = null;
    let onEventCb!: (ev: SubagentStreamFrame | null | undefined) => void;
    let onStateCb!: (st: SubagentStreamState | null | undefined) => void;
    const fetchLimits: number[] = [];

    const initialEv = makeConvEvent("e1", "初始步骤", 1, 100);
    const missedEv = makeConvEvent("e2", "断连期间补拉到的消息", 2, 200);
    const fetchResponses = [{ events: [initialEv] }, { events: [initialEv, missedEv] }];

    const ctrl = createSubagentSessionStreamController({
      deviceId: "dev-1",
      agentKey: "dev-1/hc:main",
      subKey: "sub-1",
      pollIntervalMs: 3_000,
      fetchEvents: async (limit) => {
        fetchLimits.push(limit);
        return fetchResponses.shift() ?? { events: [] };
      },
      subscribe: (onEvent, onState) => {
        onEventCb = onEvent;
        onStateCb = onState;
        return () => {};
      },
      onEventsChange: (updater) => {
        events = updater(events);
      },
      onCacheWrite: (next) => {
        cached = next;
      },
      onCacheInvalidate: () => {
        cached = null;
      },
      setIntervalFn: () => 1 as unknown as ReturnType<typeof setInterval>,
      clearIntervalFn: () => {},
    });

    await new Promise((r) => setTimeout(r, 15));
    assert.deepEqual(fetchLimits, [200]);
    assert.deepEqual(events.map((e) => e.id), ["e1"]);

    // First open: live (not stale -> no redundant backfill)
    onStateCb({ kind: "live" });
    assert.equal(ctrl.isLive(), true);
    assert.deepEqual(fetchLimits, [200]);

    // Brief disconnect (<3s) then reconnect: must immediately backfill via session.events(120)
    onStateCb({ kind: "closed" });
    assert.equal(ctrl.isLive(), false);
    onStateCb({ kind: "live" });
    assert.equal(ctrl.isLive(), true);
    await new Promise((r) => setTimeout(r, 15));

    assert.deepEqual(fetchLimits, [200, 120]);
    assert.deepEqual(events.map((e) => e.id), ["e1", "e2"]);
    assert.deepEqual((cached ?? []).map((e: ConvEvent) => e.id), ["e1", "e2"]);

    // Stream frame continues merging normally after backfill
    onEventCb({ kind: "session_event", event: makeConvEvent("e3", "重连后实时消息", 3, 300) });
    await new Promise((r) => setTimeout(r, 25));
    assert.deepEqual(events.map((e) => e.id), ["e1", "e2", "e3"]);

    ctrl.dispose();
  });

  test("handles session_replace and session_cleared atomically and fences stale in-flight RPC pages", async () => {
    let events: ConvEvent[] = [];
    let cached: ConvEvent[] | null = [];
    let invalidations = 0;
    let onEventCb!: (ev: SubagentStreamFrame | null | undefined) => void;
    let childSubs: SubSession[] = [];

    const slowInitialFetch = createDeferred<{ events: ConvEvent[] }>();

    const ctrl = createSubagentSessionStreamController({
      deviceId: "dev-1",
      agentKey: "dev-1/hc:main",
      subKey: "sub-2",
      pollIntervalMs: 0,
      fetchEvents: () => slowInitialFetch.promise,
      fetchChildren: async () => ({
        sessions: [{ key: "sub-child", status: "working", children: 0 } as SubSession],
      }),
      subscribe: (onEvent) => {
        onEventCb = onEvent;
        return () => {};
      },
      onEventsChange: (updater) => {
        events = updater(events);
      },
      onChildrenChange: (next) => {
        childSubs = next;
      },
      onCacheWrite: (next) => {
        cached = next;
      },
      onCacheInvalidate: () => {
        invalidations += 1;
        cached = null;
      },
    });

    // Receive a live pre-replace frame while initial RPC is still in-flight
    onEventCb({ kind: "session_event", event: makeConvEvent("old-1", "旧会话内容", 1, 100) });

    // Server emits session_replace with brand-new history
    const replacement = [makeConvEvent("new-1", "替换后的新上下文", 1, 500)];
    onEventCb({ kind: "session_replace", sessionKey: "sub-2", events: replacement });
    assert.deepEqual(events.map((e) => e.id), ["new-1"]);
    assert.deepEqual((cached ?? []).map((e) => e.id), ["new-1"]);

    // Stale initial RPC finally lands AFTER session_replace: epoch fence MUST drop it
    slowInitialFetch.resolve({ events: [makeConvEvent("stale-0", "过期旧页", 0, 50)] });
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(events.map((e) => e.id), ["new-1"]);
    assert.equal(childSubs.length, 1);

    // Server emits session_cleared: must wipe events & invalidate cache
    onEventCb({ kind: "session_cleared", nextSessionKey: null, ts: 900 });
    assert.deepEqual(events, []);
    assert.equal(cached, null);
    assert.ok(invalidations >= 1);

    ctrl.dispose();
  });
});

describe("P1 #3: Guarded CEF resize never resurrects closed or switched CEF tabs", () => {
  test("ignores late cefTabResize resolution after tab closes, switches, or effect disposes", async () => {
    let activeTabId: string | null = "tab-1";
    const applied: CefTabSummary[] = [];

    // Case 1: tab closes while cefTabResize is in flight
    const deferredClose = createDeferred<CefTabSummary>();
    let scheduledFn: (() => void) | null = null;
    const cancel1 = scheduleGuardedCefResize({
      reqTabId: "tab-1",
      width: 1000,
      height: 700,
      dpr: 2,
      getCurrentTabId: () => activeTabId,
      resize: () => deferredClose.promise,
      onResized: (next) => applied.push(next),
      setTimeoutFn: (fn) => {
        scheduledFn = fn;
        return 1 as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimeoutFn: () => {},
    });
    scheduledFn!();
    activeTabId = null; // user closed the tab
    deferredClose.resolve(makeCefTab("tab-1"));
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(applied.length, 0, "closed tab must never be resurrected by late resize");
    cancel1();

    // Case 2: user switches to tab-2 while tab-1 resize is in flight
    activeTabId = "tab-1";
    const deferredSwitch = createDeferred<CefTabSummary>();
    const cancel2 = scheduleGuardedCefResize({
      reqTabId: "tab-1",
      width: 1000,
      height: 700,
      dpr: 2,
      getCurrentTabId: () => activeTabId,
      resize: () => deferredSwitch.promise,
      onResized: (next) => applied.push(next),
      setTimeoutFn: (fn) => {
        scheduledFn = fn;
        return 2 as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimeoutFn: () => {},
    });
    scheduledFn!();
    activeTabId = "tab-2"; // switched to another tab
    deferredSwitch.resolve(makeCefTab("tab-1"));
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(applied.length, 0, "switched tab must never be overwritten by old tab resize");
    cancel2();

    // Case 3: effect cleanup (dispose) fires while resize is in flight for the same tabId
    activeTabId = "tab-2";
    const deferredDispose = createDeferred<CefTabSummary>();
    const cancel3 = scheduleGuardedCefResize({
      reqTabId: "tab-2",
      width: 900,
      height: 600,
      dpr: 2,
      getCurrentTabId: () => activeTabId,
      resize: () => deferredDispose.promise,
      onResized: (next) => applied.push(next),
      setTimeoutFn: (fn) => {
        scheduledFn = fn;
        return 3 as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimeoutFn: () => {},
    });
    scheduledFn!();
    cancel3();
    deferredDispose.resolve(makeCefTab("tab-2"));
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(applied.length, 0, "disposed resize effect must not write state");

    // Case 4: healthy active tab applies resized summary
    const deferredOk = createDeferred<CefTabSummary>();
    const cancel4 = scheduleGuardedCefResize({
      reqTabId: "tab-2",
      width: 1280,
      height: 800,
      dpr: 2,
      getCurrentTabId: () => activeTabId,
      resize: () => deferredOk.promise,
      onResized: (next) => applied.push(next),
      setTimeoutFn: (fn) => {
        scheduledFn = fn;
        return 4 as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimeoutFn: () => {},
    });
    scheduledFn!();
    deferredOk.resolve(makeCefTab("tab-2", "http://127.0.0.1:5173/ok"));
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(applied.length, 1);
    assert.equal(applied[0]?.tabId, "tab-2");
    cancel4();
  });
});

describe("P1 #4: executeCefNavigate propagates errors so loadFailure & exponential backoff retry run", () => {
  test("returns discriminated failure outcome without incrementing navSeq and feeds auto-retryable classifier", async () => {
    const toasts: string[] = [];
    let navSeq = 0;
    let loadFailure: { autoRetryable: boolean; delayMs: number; error: string } | null = null;

    const failed = await executeCefNavigate({
      targetUrl: "http://127.0.0.1:5173/",
      currentTab: makeCefTab("space-1"),
      navigateExisting: async () => {
        throw new Error("ERR_CONNECTION_REFUSED");
      },
      createTab: async () => {
        throw new Error("unexpected createTab");
      },
      onTabReady: () => {},
      onErrorToast: (m) => toasts.push(m),
    });

    assert.equal(failed.ok, false);
    if (!failed.ok) {
      assert.equal(failed.error, "ERR_CONNECTION_REFUSED");
      const info = classifyBrowserLoadFailure({ errorDescription: failed.error, url: "http://127.0.0.1:5173/" });
      loadFailure = { autoRetryable: info.autoRetryable, delayMs: nextLoadRetryDelayMs(0), error: failed.error };
    } else {
      navSeq += 1;
    }

    assert.equal(navSeq, 0, "failed CEF navigation must NEVER increment navSeq");
    assert.ok(loadFailure, "loadFailure banner state must be populated on CEF navigation error");
    assert.equal(loadFailure.autoRetryable, true, "local ERR_CONNECTION_REFUSED must arm exponential backoff retry");
    assert.ok(loadFailure.delayMs > 0);
    assert.deepEqual(toasts, ["ERR_CONNECTION_REFUSED"]);

    // Successful create + surface attach returns ok: true and advances navSeq
    let attached = false;
    let readyTab: CefTabSummary | null = null;
    const created = await executeCefNavigate({
      targetUrl: "http://127.0.0.1:5173/",
      currentTab: null,
      navigateExisting: async () => {
        throw new Error("unexpected navigateExisting");
      },
      createTab: async (url) => makeCefTab("space-2", url),
      attachSurface: async () => true,
      onTabReady: (t) => {
        readyTab = t;
      },
      onSurfaceAttached: (ok) => {
        attached = ok;
      },
      onErrorToast: (m) => toasts.push(m),
    });
    assert.equal(created.ok, true);
    if (created.ok) navSeq += 1;
    assert.equal(navSeq, 1);
    assert.equal(attached, true);
    assert.equal((readyTab as CefTabSummary | null)?.tabId, "space-2");
  });
});

describe("P1 #5: Standalone local CEF screenshot, external open, and space deletion skip hostd CDP", () => {
  test("routes standalone CEF screenshot via cefTabFramePng and external link via openExternalUrl without hostd RPC", async () => {
    const downloads: string[] = [];
    const openedExternal: string[] = [];
    const toasts: Array<{ msg: string; err: boolean }> = [];
    let hostdCalls = 0;

    // 5a: Standalone local CEF screenshot
    const shotOk = await runBrowserScreenshotAction({
      standaloneCefTabId: "cef-local-1",
      captureCefPng: async (id) => {
        assert.equal(id, "cef-local-1");
        return "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
      },
      normalizePng: (raw) => (raw ? `data:image/png;base64,${raw}` : null),
      downloadPng: (url) => downloads.push(url),
      runHostdScreenshot: async () => {
        hostdCalls += 1;
        return { ok: true, screenshotPath: "/tmp/should-not-run.png" };
      },
      toast: (msg, err = false) => toasts.push({ msg, err }),
    });
    assert.equal(shotOk, true);
    assert.equal(hostdCalls, 0, "standalone local CEF screenshot must never call hostd CDP");
    assert.equal(downloads.length, 1);
    assert.match(downloads[0]!, /^data:image\/png;base64,/);
    assert.equal(toasts.at(-1)?.err, false);

    // 5b: Standalone local CEF open in system browser
    const extOk = await runOpenExternalBrowserLinkAction({
      standaloneCef: true,
      currentUrl: "https://pocket.example.com/docs",
      openExternal: async (url) => {
        openedExternal.push(url);
      },
      runHostdPopout: async () => {
        hostdCalls += 1;
      },
      toast: (msg, err = false) => toasts.push({ msg, err }),
    });
    assert.equal(extOk, true);
    assert.equal(hostdCalls, 0, "standalone local CEF external open must never call hostd popout");
    assert.deepEqual(openedExternal, ["https://pocket.example.com/docs"]);
    assert.equal(toasts.at(-1)?.err, false);

    // Blank page guard in standalone CEF mode
    const blankOk = await runOpenExternalBrowserLinkAction({
      standaloneCef: true,
      currentUrl: "about:blank",
      openExternal: async (url) => {
        openedExternal.push(url);
      },
      runHostdPopout: async () => {
        hostdCalls += 1;
      },
      toast: (msg, err = false) => toasts.push({ msg, err }),
    });
    assert.equal(blankOk, false);
    assert.equal(toasts.at(-1)?.err, true);

    // Hostd-backed space still uses hostd screenshot & popout cleanly
    const hostdShot = await runBrowserScreenshotAction({
      standaloneCefTabId: null,
      captureCefPng: async () => {
        throw new Error("should not call CEF capture on hostd space");
      },
      normalizePng: () => null,
      downloadPng: () => {},
      runHostdScreenshot: async () => {
        hostdCalls += 1;
        return { ok: true, screenshotPath: "/workspace/demo/shot.png" };
      },
      toast: (msg, err = false) => toasts.push({ msg, err }),
    });
    assert.equal(hostdShot, true);
    assert.equal(hostdCalls, 1);
    assert.match(toasts.at(-1)?.msg ?? "", /shot\.png/);
  });

  test("deleting standalone local CEF space skips hostd finish RPC (zero false error toast) while hostd-backed space invokes finish", async () => {
    const events: string[] = [];
    const toasts: Array<{ msg: string; err: boolean }> = [];
    let hostdFinishCalls = 0;

    // Standalone local CEF only (space == null && portalItem == null): must NOT call hostd finish
    const standaloneDeleted = await runDeleteBrowserSpaceAction({
      cefTabId: "cef-local-2",
      hasHostdBacking: false,
      detachCefSurface: async (id) => {
        events.push(`detach:${id}`);
      },
      closeCefTab: async (id) => {
        events.push(`close:${id}`);
      },
      clearLocalCefState: () => events.push("clear"),
      runHostdFinish: async () => {
        hostdFinishCalls += 1;
        toasts.push({ msg: "space not found", err: true });
        return { ok: false };
      },
      toast: (msg, err = false) => toasts.push({ msg, err }),
      onModalClose: () => events.push("modalClose"),
      onClosedSpace: () => events.push("closedSpace"),
    });
    assert.equal(standaloneDeleted, true);
    assert.equal(hostdFinishCalls, 0, "standalone local CEF deletion must not call hostd finish RPC");
    assert.deepEqual(events, ["detach:cef-local-2", "close:cef-local-2", "clear", "modalClose", "closedSpace"]);
    assert.equal(toasts.some((t) => t.err), false, "standalone CEF deletion must not emit error toast");
    assert.equal(toasts.at(-1)?.msg, "已删除浏览器空间");

    // Hostd-backed space (space || portalItem exists): MUST invoke hostd finish RPC
    let closedCallbackCount = 0;
    const hostdDeleted = await runDeleteBrowserSpaceAction({
      cefTabId: null,
      hasHostdBacking: true,
      closeCefTab: async () => {},
      clearLocalCefState: () => {},
      runHostdFinish: async () => {
        hostdFinishCalls += 1;
        return { ok: true };
      },
      toast: (msg, err = false) => toasts.push({ msg, err }),
      onModalClose: () => {},
      onClosedSpace: () => {
        closedCallbackCount += 1;
      },
    });
    assert.equal(hostdDeleted, true);
    assert.equal(hostdFinishCalls, 1);
    assert.equal(closedCallbackCount, 1);
  });
});
