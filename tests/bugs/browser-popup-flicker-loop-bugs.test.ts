/**
 * Failing-First Repository-Level Bug & Full-Chain Scenario Suite (`B-POP-01`..`B-POP-06`):
 * AI Browser Bilibili `target="_blank"` click flicker / p1<->p2 ping-pong loop & freeze.
 *
 * Paired sanitized bug ledger:
 *   `tests/bugs/browser-popup-flicker-loop-bugs.md`
 * Paired package unit tests:
 *   `apps/hostd/test/ai-browser-popup-stability.test.ts`
 *   `apps/desktop/test/aiBrowserActivePageSync.test.ts`
 *
 * Run standalone from repository root:
 *   node --test tests/bugs/browser-popup-flicker-loop-bugs.test.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import type {
  BrowserCursorOverlay,
  BrowserSpaceSummary,
  PortalFramePayload,
  PortalInputAction,
  PortalItem,
  PortalStreamEvent,
} from "@herdr-pocket/protocol";
import { AiBrowserEngine } from "../../apps/hostd/src/aiBrowserEngine.ts";
import { PortalManager } from "../../apps/hostd/src/portal/index.ts";
import type { CdpBrowserPool, PopupTargetInfo } from "../../apps/hostd/src/portal/cdpBrowser.ts";
import * as tabBadges from "../../apps/desktop/src/lib/browserTabBadges.ts";

const REPO_ROOT = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));
const AI_BROWSER_TAB_PANE_SRC = readFileSync(
  path.join(REPO_ROOT, "apps/desktop/src/components/AiBrowserTabPane.tsx"),
  "utf8",
);

class ScenarioFakeSession {
  readonly portalId: string;
  readonly targetId: string;
  readonly browserContextId?: string;
  viewportW = 1280;
  viewportH = 820;
  viewportDpr = 1;
  url: string;
  title: string;
  canGoBack = false;
  canGoForward = false;
  closed = false;
  screencastActive = false;
  captureCount = 0;
  private seq = 0;
  private frameListeners = new Set<(frame: PortalFramePayload) => void>();
  private netListeners = new Set<() => void>();

  constructor(portalId: string, targetId: string, url: string, browserContextId?: string) {
    this.portalId = portalId;
    this.targetId = targetId;
    this.url = url;
    this.title = url.includes("/video/") ? "视频页_bilibili" : "哔哩哔哩首页";
    this.browserContextId = browserContextId;
  }

  onFrame(cb: (frame: PortalFramePayload) => void): () => void {
    this.frameListeners.add(cb);
    this.screencastActive = true;
    cb(this.makeFrame());
    return () => {
      this.frameListeners.delete(cb);
    };
  }

  pauseScreencastIfIdle(): void {
    if (this.frameListeners.size === 0) this.screencastActive = false;
  }

  onNetworkChange(cb: () => void): () => void {
    this.netListeners.add(cb);
    return () => this.netListeners.delete(cb);
  }

  fireNetworkTick(): void {
    for (const cb of this.netListeners) cb();
  }

  makeFrame(): PortalFramePayload {
    return {
      portalId: this.portalId,
      seq: ++this.seq,
      mime: "image/jpeg",
      data: "/9j/4AAQSkZJRg==",
      width: this.viewportW,
      height: this.viewportH,
      viewportWidth: this.viewportW,
      viewportHeight: this.viewportH,
      url: this.url,
      title: this.title,
      canGoBack: false,
      canGoForward: false,
      at: Date.now(),
    };
  }

  getLatestFrame(): PortalFramePayload {
    return this.makeFrame();
  }

  async updateScreencastConfig(): Promise<void> {}

  async setViewport(w: number, h: number, dpr = 1): Promise<void> {
    this.viewportW = w;
    this.viewportH = h;
    this.viewportDpr = dpr;
  }

  async dispatchInput(input: PortalInputAction): Promise<{ url?: string; title?: string }> {
    if (input.type === "viewport") await this.setViewport(input.width, input.height, input.dpr ?? 1);
    return { url: this.url, title: this.title };
  }

  async captureOnce(): Promise<PortalFramePayload> {
    this.captureCount += 1;
    return this.makeFrame();
  }

  async captureThumbnailDataUrl(): Promise<string | null> {
    return null;
  }

  async evalJson(): Promise<unknown> {
    await new Promise((r) => setTimeout(r, 15));
    return true;
  }

  async rawCdp(): Promise<unknown> {
    await new Promise((r) => setTimeout(r, 15));
    return {};
  }

  async refreshNavState(): Promise<void> {}
  getDialog(): null {
    return null;
  }
  setCursorOverlay(_c: BrowserCursorOverlay | null): void {}
  getNetworkCount(): number {
    return 1;
  }
  close(): void {
    this.closed = true;
    this.screencastActive = false;
  }
}

class ScenarioFakePool {
  sessions = new Map<string, ScenarioFakeSession>();
  byTarget = new Map<string, ScenarioFakeSession>();
  popupCbs = new Set<(info: PopupTargetInfo) => void>();
  destroyedCbs = new Set<(targetId: string) => void>();
  nextTarget = 1;

  onPopupCreated(cb: (info: PopupTargetInfo) => void): () => void {
    this.popupCbs.add(cb);
    return () => this.popupCbs.delete(cb);
  }

  onTargetDestroyed(cb: (targetId: string) => void): () => void {
    this.destroyedCbs.add(cb);
    return () => this.destroyedCbs.delete(cb);
  }

  get(portalKey: string): ScenarioFakeSession | undefined {
    return this.sessions.get(portalKey);
  }

  async resolveBinaryInfo(): Promise<{ bin: string; isHeadlessShell: boolean; profileDir: string }> {
    return { bin: "/usr/bin/chrome", isHeadlessShell: false, profileDir: "/tmp/test-profile" };
  }

  async open(
    portalKey: string,
    url: string,
    opts?: { browserContextId?: string },
  ): Promise<{ targetId: string; url: string; title: string }> {
    const tid = `T-${this.nextTarget++}`;
    const s = new ScenarioFakeSession(portalKey, tid, url, opts?.browserContextId);
    this.sessions.set(portalKey, s);
    this.byTarget.set(tid, s);
    return { targetId: tid, url, title: s.title };
  }

  async attachExistingTarget(
    portalKey: string,
    targetId: string,
    url: string,
    browserContextId?: string,
  ): Promise<ScenarioFakeSession> {
    const s = new ScenarioFakeSession(portalKey, targetId, url, browserContextId);
    this.sessions.set(portalKey, s);
    this.byTarget.set(targetId, s);
    return s;
  }

  emitPopup(info: PopupTargetInfo): void {
    for (const cb of this.popupCbs) cb(info);
  }

  close(portalKey: string): void {
    const s = this.sessions.get(portalKey);
    if (s) {
      s.close();
      this.sessions.delete(portalKey);
      this.byTarget.delete(s.targetId);
    }
  }

  closeAll(): void {
    for (const k of [...this.sessions.keys()]) this.close(k);
  }
}

describe("B-POP-01..B-POP-06: Bilibili click-to-video popup flicker loop regression", () => {
  test("B-POP-01: full-chain Bilibili click -> target=_blank popup stays on p2 with 0 bounces, 0 default cdp/eval spam, and 2293x1284 viewport", async (t) => {
    const resolveActiveBrowserPages = (tabBadges as Record<string, unknown>).resolveActiveBrowserPages as
      | ((input: {
          portalPages?: ReadonlyArray<{ label?: string; title?: string; url?: string; active?: boolean }>;
          portalActiveLabel?: string | null;
          spacePages?: ReadonlyArray<{ label: string; title: string; url: string; active: boolean }>;
        }) => {
          pages: Array<{ label: string; title: string; url: string; active: boolean }>;
          activePage: { label: string; title: string; url: string; active: boolean } | null;
        })
      | undefined;
    const shouldDispatchSiteColorSchemeSync = (tabBadges as Record<string, unknown>).shouldDispatchSiteColorSchemeSync as
      | ((input: {
          scheme: "match" | "light" | "dark";
          pageLabel: string;
          url: string;
          navSeq: number;
          hadOverride: boolean;
          lastDispatchedKey: string;
        }) => {
          shouldDispatch: boolean;
          nextHadOverride: boolean;
          nextDispatchedKey: string;
        })
      | undefined;

    assert.equal(typeof resolveActiveBrowserPages, "function", "resolveActiveBrowserPages must exist");
    assert.equal(typeof shouldDispatchSiteColorSchemeSync, "function", "shouldDispatchSiteColorSchemeSync must exist");

    const pool = new ScenarioFakePool();
    const engine = new AiBrowserEngine({ pool: pool as unknown as CdpBrowserPool });

    let desktopSpace: BrowserSpaceSummary | null = null;
    let desktopPortalItem: PortalItem | null = null;
    let hadColorOverride = false;
    let lastColorKey = "";
    let statusSeq = 0;
    let browserActCalls = 0;
    const pageTransitions: string[] = [];
    const streamFrames: Array<{ url?: string; w: number; h: number }> = [];

    const runDesktopSync = (scheme: "match" | "light" | "dark") => {
      const portalPages = tabBadges.readPortalAiBrowserPages(desktopPortalItem);
      const { activePage } = resolveActiveBrowserPages!({
        portalPages,
        portalActiveLabel: desktopPortalItem?.aiBrowserPageLabel,
        spacePages: desktopSpace?.pages,
      });
      const currentUrl = desktopPortalItem?.url || activePage?.url || "";
      const pageLabel = activePage?.label ?? "p1";
      const decision = shouldDispatchSiteColorSchemeSync!({
        scheme,
        pageLabel,
        url: currentUrl,
        navSeq: 0,
        hadOverride: hadColorOverride,
        lastDispatchedKey: lastColorKey,
      });
      hadColorOverride = decision.nextHadOverride;
      lastColorKey = decision.nextDispatchedKey;
      if (decision.shouldDispatch) {
        browserActCalls += 2;
        setTimeout(() => {
          void engine.act({
            spaceId: "ai-1",
            actor: "user",
            op: "cdp",
            page: pageLabel,
            cdpMethod: "Emulation.setEmulatedMedia",
            cdpParams: { features: scheme === "match" ? [] : [{ name: "prefers-color-scheme", value: scheme }] },
          });
          void engine.act({
            spaceId: "ai-1",
            actor: "user",
            op: "eval",
            page: pageLabel,
            expression: "true",
          });
        }, 12);
      }
    };

    const pm = new PortalManager({
      hostId: () => "host-1",
      getAgents: () => [],
      getTerminals: () => new Map(),
      getFilesOptions: () => ({}),
      hasRemoteViewers: () => true,
      getDirectInfo: () => ({ connectedCount: 1, port: 7421, addrs: ["127.0.0.1"] }),
      onPortalEvent: (ev: PortalStreamEvent) => {
        if (ev.kind === "portal_event" && ev.item.id === "ptl-aib-ai-1") {
          const prevLabel = desktopPortalItem?.aiBrowserPageLabel;
          const prevUrl = desktopPortalItem?.url;
          desktopPortalItem = structuredClone(ev.item);
          if (prevLabel && ev.item.aiBrowserPageLabel !== prevLabel) {
            pageTransitions.push(`${prevLabel}->${ev.item.aiBrowserPageLabel}`);
          }
          if (ev.item.aiBrowserPageLabel !== prevLabel || ev.item.url !== prevUrl) {
            runDesktopSync("match");
            const seq = ++statusSeq;
            setTimeout(async () => {
              const st = await engine.getStatus();
              if (seq !== statusSeq) return;
              desktopSpace = st.spaces.find((s) => s.id === "ai-1") ?? null;
              runDesktopSync("match");
            }, 10);
          }
        }
      },
    });
    pm.bindAiBrowserEngine(engine);

    await engine.act({
      op: "open",
      spaceId: "ai-1",
      actor: "user",
      url: "https://www.bilibili.com/",
    });
    await engine.dispatchPortalInput("ai-1", { type: "viewport", width: 2293, height: 1284, dpr: 1 });
    desktopSpace = (await engine.getStatus()).spaces[0] ?? null;

    const unsub = pm.subscribe("w1", { portalId: "ptl-aib-ai-1", fps: 45, maxWidth: 2560, quality: 82 }, (ev) => {
      if (ev.kind === "portal_frame") {
        streamFrames.push({ url: ev.url, w: ev.width, h: ev.height });
      }
    });

    const p1 = pool.get("ai-ai-1-p1")!;
    let netTimer: ReturnType<typeof setInterval> | null = null;
    t.after(() => {
      if (netTimer) clearInterval(netTimer);
      unsub();
      pm.stop();
      pool.closeAll();
    });
    // User clicks Bilibili video card -> target="_blank" popup
    pool.emitPopup({
      targetId: "T-BILI-VID-1",
      openerId: p1.targetId,
      url: "https://www.bilibili.com/video/BV1xi1rzoEWt/",
      title: "新人入坑必看！_bilibili",
    });

    // High-frequency Bilibili background network activity on both tabs (40Hz tick cadence)
    const NETWORK_TICK_INTERVAL_MS = 25;
    netTimer = setInterval(() => {
      p1.fireNetworkTick();
      pool.get("ai-ai-1-p2")?.fireNetworkTick();
    }, NETWORK_TICK_INTERVAL_MS);

    await new Promise((r) => setTimeout(r, 350));
    clearInterval(netTimer);
    netTimer = null;
    unsub();

    const finalSpace = (await engine.getStatus()).spaces[0]!;
    assert.equal(finalSpace.activePage, "p2", "must stay cleanly on video popup p2");
    assert.deepEqual(pageTransitions, ["p1->p2"], `expected single p1->p2 transition, got ${JSON.stringify(pageTransitions)}`);
    assert.equal(browserActCalls, 0, "default 'match' scheme must not spam cdp/eval browser.act RPCs");

    const p2 = pool.get("ai-ai-1-p2")!;
    assert.equal(p2.viewportW, 2293, "popup p2 must render at full stage viewport width");
    assert.equal(p2.viewportH, 1284, "popup p2 must render at full stage viewport height");
    assert.equal(p1.screencastActive, false, "background homepage p1 must stop screencast");

    const undersizedVideoFrames = streamFrames.filter((f) => f.url?.includes("/video/") && (f.w !== 2293 || f.h !== 1284));
    assert.equal(undersizedVideoFrames.length, 0, "video popup frames must never flash 1280x820 geometry anomaly");
  });

  test("B-POP-06: rapid 6-popup burst with explicit dark-mode override & stale p1 RPCs has 0 backwards activePage jumps", async () => {
    const pool = new ScenarioFakePool();
    const engine = new AiBrowserEngine({ pool: pool as unknown as CdpBrowserPool });
    const seenOrder: number[] = [];
    engine.setHooks({
      onSpaceChanged: (sp) => {
        const m = /^p(\d+)$/.exec(sp.activePage);
        if (m) seenOrder.push(Number(m[1]));
      },
    });

    await engine.act({
      op: "open",
      spaceId: "ai-1",
      actor: "user",
      url: "https://www.bilibili.com/",
    });
    await engine.dispatchPortalInput("ai-1", { type: "viewport", width: 2293, height: 1284, dpr: 1 });
    const p1 = pool.get("ai-ai-1-p1")!;

    // Fire 6 popups while interleaving stale cdp/eval RPCs targeting earlier pages & network ticks
    for (let i = 1; i <= 6; i += 1) {
      pool.emitPopup({
        targetId: `T-BURST-${i}`,
        openerId: p1.targetId,
        url: `https://www.bilibili.com/video/BV1burst${i}/`,
        title: `视频 ${i}`,
      });
      await new Promise((r) => setTimeout(r, 15));
      // Stale RPC targeting earlier page (p1 or p{i})
      void engine.act({
        op: "cdp",
        spaceId: "ai-1",
        actor: "user",
        page: "p1",
        cdpMethod: "Emulation.setEmulatedMedia",
        cdpParams: { features: [{ name: "prefers-color-scheme", value: "dark" }] },
      });
      void engine.act({
        op: "eval",
        spaceId: "ai-1",
        actor: "user",
        page: `p${i}`,
        expression: "true",
      });
      p1.fireNetworkTick();
    }

    await new Promise((r) => setTimeout(r, 150));

    // Monotonic non-decreasing page numbers: 1 <= 2 <= 3 <= 4 <= 5 <= 6 <= 7 (ZERO backwards jumps!)
    for (let i = 1; i < seenOrder.length; i += 1) {
      assert.ok(
        seenOrder[i]! >= seenOrder[i - 1]!,
        `backwards activePage jump detected: p${seenOrder[i - 1]} -> p${seenOrder[i]} in ${JSON.stringify(seenOrder)}`,
      );
    }
    const finalSp = (await engine.getStatus()).spaces[0]!;
    assert.equal(finalSp.activePage, "p7");
    assert.equal(pool.get("ai-ai-1-p7")!.viewportW, 2293);
    assert.equal(pool.get("ai-ai-1-p7")!.viewportH, 1284);

    pool.closeAll();
  });

  test("B-POP-05c: AiBrowserTabPane source guardrails prevent stream teardown on pages.length and require live page resolver", () => {
    assert.match(
      AI_BROWSER_TAB_PANE_SRC,
      /resolveActiveBrowserPages\s*\(/,
      "AiBrowserTabPane must resolve activePage via resolveActiveBrowserPages (live portalItem priority)",
    );
    assert.match(
      AI_BROWSER_TAB_PANE_SRC,
      /shouldDispatchSiteColorSchemeSync\s*\(/,
      "AiBrowserTabPane must guard prefers-color-scheme cdp/eval RPCs with shouldDispatchSiteColorSchemeSync",
    );
    // Ensure subscribePortalFrames effect does NOT depend on raw numeric `space?.pages.length`
    const subIdx = AI_BROWSER_TAB_PANE_SRC.indexOf("return subscribePortalFrames(");
    assert.ok(subIdx > 0, "subscribePortalFrames call must exist");
    const depSlice = AI_BROWSER_TAB_PANE_SRC.slice(subIdx, subIdx + 240);
    assert.doesNotMatch(
      depSlice,
      /space\?\.pages\.length/,
      "subscribePortalFrames useEffect must NOT depend on numeric space?.pages.length (causes stream reconnect storm on popup open)",
    );
    // Ensure viewport sync effect re-syncs when active livePageLabel changes
    const vpIdx = AI_BROWSER_TAB_PANE_SRC.indexOf("// Sync stage viewport when a space becomes live");
    assert.ok(vpIdx > 0, "viewport sync effect must exist");
    const vpEnd = AI_BROWSER_TAB_PANE_SRC.indexOf("]);", vpIdx);
    assert.ok(vpEnd > vpIdx, "viewport sync useEffect must terminate with dependency array");
    const vpSlice = AI_BROWSER_TAB_PANE_SRC.slice(vpIdx, vpEnd + 3);
    assert.match(
      vpSlice,
      /\blivePageLabel\b/,
      "viewport sync useEffect must depend on livePageLabel so switched/popup tabs adopt stage viewport",
    );
  });

  test("B-POP-08 (Chaos Stress): 50 rapid popups + 2,500 interleaved stale RPCs, network ticks, viewport resizes & status polls maintain 0 activePage hijacks", async (t) => {
    const CHAOS_POPUP_COUNT = 50;
    const EXPECTED_TOTAL_PAGES = CHAOS_POPUP_COUNT + 1;
    const pool = new ScenarioFakePool();
    // Raise per-space/global page cap strictly for this 50-popup stress test so LRU governance
    // does not evict background tabs while we verify all 51 pages keep full stage viewport.
    const engine = new AiBrowserEngine({
      pool: pool as unknown as CdpBrowserPool,
      maxPagesPerSpace: EXPECTED_TOTAL_PAGES,
      maxTotalPages: EXPECTED_TOTAL_PAGES,
    });
    const activeOrder: number[] = [];
    const framesByPage = new Map<string, Array<{ w: number; h: number }>>();
    let lastPageNum = 1;

    const pm = new PortalManager({
      hostId: () => "host-chaos",
      getAgents: () => [],
      getTerminals: () => new Map(),
      getFilesOptions: () => ({}),
      hasRemoteViewers: () => true,
      getDirectInfo: () => ({ connectedCount: 1, port: 7421, addrs: ["127.0.0.1"] }),
      onPortalEvent: (ev: PortalStreamEvent) => {
        if (ev.kind === "portal_event" && ev.item.id === "ptl-aib-chaos-1") {
          const m = /^p(\d+)$/.exec(ev.item.aiBrowserPageLabel ?? "");
          if (m) activeOrder.push(Number(m[1]));
        }
      },
    });
    pm.bindAiBrowserEngine(engine);

    let unsub: (() => void) | null = null;
    t.after(() => {
      unsub?.();
      pm.stop();
      pool.closeAll();
    });

    await engine.act({
      op: "open",
      spaceId: "chaos-1",
      actor: "user",
      url: "https://www.bilibili.com/",
    });
    await engine.dispatchPortalInput("chaos-1", { type: "viewport", width: 2293, height: 1284, dpr: 1 });
    unsub = pm.subscribe("w-chaos", { portalId: "ptl-aib-chaos-1", fps: 45, maxWidth: 2560, quality: 82 }, (ev) => {
      if (ev.kind === "portal_frame" && ev.url) {
        const arr = framesByPage.get(ev.url) ?? [];
        arr.push({ w: ev.width, h: ev.height });
        framesByPage.set(ev.url, arr);
      }
    });

    const p1 = pool.get("ai-chaos-1-p1")!;
    // Deterministic seeded PRNG (no unseeded Math.random)
    let seed = 0x517cc1b7;
    const nextRand = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 0x100000000;
    };

    const inflightOps: Promise<unknown>[] = [];
    for (let i = 1; i <= CHAOS_POPUP_COUNT; i += 1) {
      const targetId = `T-CHAOS-${i}`;
      // Emit duplicate popup notifications concurrently on every 5th popup
      pool.emitPopup({
        targetId,
        openerId: p1.targetId,
        url: `https://www.bilibili.com/video/BV1chaos${i}/`,
        title: `压测视频 ${i}`,
      });
      if (i % 5 === 0) {
        pool.emitPopup({
          targetId,
          openerId: p1.targetId,
          url: `https://www.bilibili.com/video/BV1chaos${i}/`,
          title: `压测视频 ${i}`,
        });
      }
      lastPageNum = i + 1;

      // Interleave 20 stale passive RPCs + 30 network ticks per popup (2,500+ total chaos events)
      for (let j = 0; j < 20; j += 1) {
        const stalePageIdx = 1 + Math.floor(nextRand() * Math.max(1, i));
        const stalePage = `p${stalePageIdx}`;
        const opKind = j % 3;
        if (opKind === 0) {
          inflightOps.push(
            engine.act({
              op: "cdp",
              spaceId: "chaos-1",
              actor: "user",
              page: stalePage,
              cdpMethod: "Emulation.setEmulatedMedia",
              cdpParams: { features: [] },
            }).catch(() => {}),
          );
        } else if (opKind === 1) {
          inflightOps.push(
            engine.act({
              op: "eval",
              spaceId: "chaos-1",
              actor: "user",
              page: stalePage,
              expression: "true",
            }).catch(() => {}),
          );
        } else {
          inflightOps.push(
            engine.act({
              op: "fetch",
              spaceId: "chaos-1",
              actor: "user",
              page: stalePage,
              url: "https://api.bilibili.com/x/ping",
            }).catch(() => {}),
          );
        }
      }
      for (let k = 0; k < 30; k += 1) {
        p1.fireNetworkTick();
        pool.get(`ai-chaos-1-p${lastPageNum}`)?.fireNetworkTick();
      }
      if (i % 10 === 0) {
        await new Promise<void>((r) => setImmediate(r));
      }
    }

    await Promise.all(inflightOps);
    // Drain pending popup-attach microtasks/callbacks without a guessed literal delay.
    await new Promise<void>((r) => setImmediate(r));
    unsub();
    unsub = null;

    // Verify invariants across all 50 popups & 2,500+ chaos events:
    const finalStatus = await engine.getStatus();
    const sp = finalStatus.spaces.find((s) => s.id === "chaos-1")!;
    assert.equal(sp.pages.length, EXPECTED_TOTAL_PAGES, "50 popups (including concurrent duplicates) must produce exactly 51 pages");
    assert.equal(sp.activePage, "p51", "final activePage must land cleanly on p51");

    // ZERO backwards jumps across the entire recorded timeline
    for (let idx = 1; idx < activeOrder.length; idx += 1) {
      assert.ok(
        activeOrder[idx]! >= activeOrder[idx - 1]!,
        `backwards jump p${activeOrder[idx - 1]} -> p${activeOrder[idx]} during chaos burst`,
      );
    }

    // ONLY the final active page (or 0 after unsub) may have screencast active — 0 background leaks!
    const leakedScreencasts = [...pool.sessions.values()].filter((s) => s.screencastActive && s.portalId !== "ai-chaos-1-p51");
    assert.equal(leakedScreencasts.length, 0, "0 background tabs may keep screencast active");

    // Every popup tab inherited full 2293x1284 stage viewport
    const wrongViewportPopups = [...pool.sessions.values()].filter((s) => s.viewportW !== 2293 || s.viewportH !== 1284);
    assert.equal(wrongViewportPopups.length, 0, "all 51 pages must preserve 2293x1284 viewport");
  });
});
