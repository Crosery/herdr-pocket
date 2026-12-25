/**
 * Permanent P0 Regression & Stress Suite (Hostd — Track 2 TICK-B17-AIBROWSER-HUMAN-INPUT-RELIABLE):
 *   1. Bounded `HumanInputLane` per-command timeout (`HUMAN_INPUT_CDP_TIMEOUT_MS = 2_500ms`) prevents
 *      a hung 10s CDP `Input.dispatchMouseEvent` from wedging subsequent human clicks; recovery click
 *      executes in < 50ms with clean latency & recovery telemetry (`ok`, `timedOut`, `recovered`, `ms`).
 *   2. Stale `pendingMove` preemption on discrete input, bounded queue depth (`HUMAN_INPUT_QUEUE_MAX_PENDING = 8`),
 *      stale age expiry (`HUMAN_INPUT_STALE_DROP_AGE_MS = 4_000ms`), and unconditional paired `pointer_up`
 *      preservation (NEVER dropping held mouse button releases under overflow or staleness).
 *   3. Immediate `pendingViewport` flush (`698x902` replacing stale `1280x820`) on `agentWorking -> agentHandoff`
 *      (explicit `handoff`, auth-gate handoff, and `tryOwnerDelegatedResume` live auth-gate handoff) BEFORE
 *      any human click arrives, AND strictly BEFORE `sess.dispatchInput(input)` on direct click takeover from
 *      `agentWorking`, plus in-flight resize frame-geometry mapping without 2.02x distortion.
 */
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { describe, test } from "node:test";
import type { PortalInputAction } from "@herdr-pocket/protocol";
import { WebSocketServer } from "ws";
import { AiBrowserEngine } from "../src/aiBrowserEngine.ts";
import { CdpSession, type CdpBrowserPool } from "../src/portal/cdpBrowser.ts";
import {
  HUMAN_INPUT_CDP_TIMEOUT_MS,
  HUMAN_INPUT_QUEUE_MAX_PENDING,
  HUMAN_INPUT_STALE_DROP_AGE_MS,
  HUMAN_VIEWPORT_FLUSH_TIMEOUT_MS,
  HumanInputLane,
  HumanInputTimeoutError,
  resolveHumanInputViewport,
  type HumanInputDispatchTelemetry,
} from "../src/portal/humanInputLane.ts";

class ViewportOrderFakeSession {
  readonly portalId: string;
  readonly targetId: string;
  url: string;
  title = "Demo Page";
  viewportW = 1280;
  viewportH = 820;
  viewportDpr = 1;
  closed = false;
  evalHandler: ((expr: string) => Promise<unknown>) | null = null;
  dispatchThrowsTimeout = false;
  setViewportDelayMs = 0;
  readonly delayTimers: NodeJS.Timeout[] = [];
  viewportSyncedCount = 0;
  readonly callLog: Array<{ op: string; detail: string; viewportW: number; viewportH: number }> = [];
  readonly clickedCoords: Array<{ x: number; y: number; viewportW: number; viewportH: number }> = [];

  constructor(portalId: string, targetId: string, url: string) {
    this.portalId = portalId;
    this.targetId = targetId;
    this.url = url;
  }

  onFrame(): () => void { return () => {}; }
  onNetwork(): () => void { return () => {}; }
  onNetworkChange(): () => void { return () => {}; }
  getLatestFrame() { return null; }
  listNetwork() { return []; }
  getNetworkCount() { return 0; }
  setCursorOverlay(): void {}
  setAuthBlackout(): void {}
  markHumanInputViewportSynced(): void { this.viewportSyncedCount += 1; }
  async refreshNavState(): Promise<void> {}
  async captureThumbnail(): Promise<string | null> { return null; }
  async releaseAllHeldInputs() { return { releasedKeys: [], releasedMouseButtons: [] as Array<"left" | "right" | "middle"> }; }

  async evalJson<T = unknown>(expr: string): Promise<T> {
    if (this.evalHandler) return (await this.evalHandler(expr)) as T;
    return null as T;
  }

  async setViewport(width: number, height: number, dpr = 1): Promise<void> {
    if (this.setViewportDelayMs > 0) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, this.setViewportDelayMs);
        timer.unref?.();
        this.delayTimers.push(timer);
      });
    }
    this.viewportW = width;
    this.viewportH = height;
    this.viewportDpr = dpr;
    this.callLog.push({ op: "setViewport", detail: `${width}x${height}@${dpr}`, viewportW: width, viewportH: height });
  }

  async dispatchInput(input: PortalInputAction): Promise<{ url?: string; title?: string }> {
    if (input.type === "viewport") {
      await this.setViewport(input.width, input.height, input.dpr ?? 1);
      return { url: this.url, title: this.title };
    }
    if (input.type === "pointer" && Number.isFinite(input.nx) && Number.isFinite(input.ny)) {
      const x = Math.round(Math.min(1, Math.max(0, input.nx)) * this.viewportW);
      const y = Math.round(Math.min(1, Math.max(0, input.ny)) * this.viewportH);
      this.clickedCoords.push({ x, y, viewportW: this.viewportW, viewportH: this.viewportH });
      this.callLog.push({
        op: `dispatchInput:${input.action}`,
        detail: `(${x},${y})`,
        viewportW: this.viewportW,
        viewportH: this.viewportH,
      });
    } else {
      this.callLog.push({ op: `dispatchInput:${input.type}`, detail: input.type, viewportW: this.viewportW, viewportH: this.viewportH });
    }
    if (this.dispatchThrowsTimeout) {
      throw new HumanInputTimeoutError("CDP Input.dispatchMouseEvent 响应超时 (2500ms)");
    }
    return { url: this.url, title: this.title };
  }

  close(): void {
    this.closed = true;
    for (const t of this.delayTimers) clearTimeout(t);
    this.delayTimers.length = 0;
  }
}

class ViewportOrderFakePool {
  private sessions = new Map<string, ViewportOrderFakeSession>();
  private seq = 0;
  onPopupCreated(): () => void { return () => {}; }
  onTargetDestroyed(): () => void { return () => {}; }
  async resolveBinaryInfo() { return { bin: "mock-chromium", isHeadlessShell: false, profileDir: "/mock/profile" }; }
  get(portalKey: string) {
    const s = this.sessions.get(portalKey);
    return s && !s.closed ? s : undefined;
  }
  async open(portalKey: string, url: string) {
    const existing = this.get(portalKey);
    if (existing) return { url: existing.url, title: existing.title, targetId: existing.targetId };
    const sess = new ViewportOrderFakeSession(portalKey, `tgt-${++this.seq}`, url);
    this.sessions.set(portalKey, sess);
    return { url: sess.url, title: sess.title, targetId: sess.targetId };
  }
  close(portalKey: string): void {
    this.sessions.get(portalKey)?.close();
    this.sessions.delete(portalKey);
  }
  closeAll(): void {
    for (const s of this.sessions.values()) s.close();
    this.sessions.clear();
  }
  async disposeBrowserContext(): Promise<void> {}
  shutdown(): void { this.closeAll(); }
}

describe("Track 2 P0 Hostd: HumanInputLane & Immediate Viewport Alignment", () => {
  test("exports exact named constants with zero magic-number drift", () => {
    assert.equal(HUMAN_INPUT_CDP_TIMEOUT_MS, 2_500);
    assert.equal(HUMAN_INPUT_QUEUE_MAX_PENDING, 8);
    assert.equal(HUMAN_INPUT_STALE_DROP_AGE_MS, 4_000);
  });

  test("real CdpSession recovers from hung 10s Input.dispatchMouseEvent in <= 2.5s and delivers next click in < 50ms", async (t) => {
    const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await once(server, "listening");
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");

    const hungTimers: NodeJS.Timeout[] = [];
    const receivedMouse: Array<{ type: string; x: number; y: number }> = [];
    let hungInjected = false;

    server.on("connection", (ws) => {
      ws.on("message", (raw) => {
        const msg = JSON.parse(String(raw)) as { id: number; method: string; params?: Record<string, unknown> };
        if (msg.method === "Input.dispatchMouseEvent") {
          const p = (msg.params ?? {}) as { type: string; x: number; y: number };
          receivedMouse.push({ type: p.type, x: p.x, y: p.y });
          // Simulate a stalled renderer/iframe hanging the very first mousePressed for 10s
          if (!hungInjected && p.type === "mousePressed") {
            hungInjected = true;
            const delayed = setTimeout(() => {
              if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ id: msg.id, result: {} }));
            }, 10_000);
            delayed.unref?.();
            hungTimers.push(delayed);
            return;
          }
        }
        ws.send(JSON.stringify({ id: msg.id, result: {} }));
      });
    });

    const sess = new CdpSession("ptl-aib-ai-4", "tgt-ai-4", "https://pocket.example.com/verify", undefined, false, {
      width: 698,
      height: 902,
      dpr: 2,
    });

    t.after(() => {
      for (const timer of hungTimers) clearTimeout(timer);
      sess.close();
      for (const ws of server.clients) ws.terminate();
      server.close();
    });

    await sess.connect(`ws://127.0.0.1:${addr.port}`, { skipInitialNavigate: true });

    const hungStart = performance.now();
    const hungClickPromise = sess.dispatchInput({ type: "pointer", action: "down", nx: 0.5, ny: 0.5, button: "left" });

    // Wait briefly so the hung mousePressed is actively in-flight on CDP, then enqueue a recovery click.
    await new Promise((r) => setTimeout(r, 30));
    let recoveryDispatchStartedAt = 0;
    const recoveryPromise = hungClickPromise.catch((err) => {
      recoveryDispatchStartedAt = performance.now();
      return err;
    });

    const nextClickPromise = sess.dispatchInput({ type: "pointer", action: "up", nx: 0.5, ny: 0.5, button: "left" });
    const hungErr = await recoveryPromise;
    const hungElapsedMs = performance.now() - hungStart;

    assert.ok(hungErr instanceof HumanInputTimeoutError, "hung CDP input must reject with HumanInputTimeoutError");
    assert.equal(hungErr.code, "HUMAN_INPUT_TIMEOUT");
    assert.equal(hungErr.timedOut, true);
    assert.ok(
      hungElapsedMs >= HUMAN_INPUT_CDP_TIMEOUT_MS - 150 && hungElapsedMs <= HUMAN_INPUT_CDP_TIMEOUT_MS + 600,
      `hung CDP mousePressed must bound timeout near ${HUMAN_INPUT_CDP_TIMEOUT_MS}ms (got ${Math.round(hungElapsedMs)}ms, never 10s/12s)`,
    );

    await nextClickPromise;
    const recoveryElapsedMs = performance.now() - recoveryDispatchStartedAt;
    assert.ok(
      recoveryElapsedMs < 50,
      `subsequent click after timeout recovery must deliver in < 50ms (got ${recoveryElapsedMs.toFixed(1)}ms)`,
    );

    const stats = sess.getHumanInputStats();
    assert.equal(stats.totalTimedOut, 1);
    assert.equal(stats.totalRecovered, 1);
    assert.equal(stats.lastTelemetry?.ok, true);
    assert.equal(stats.lastTelemetry?.recovered, true);
    assert.equal(stats.heldButtons.length, 0, "paired mouse up must release held button cleanly");
    assert.ok(
      receivedMouse.some((m) => m.type === "mouseReleased" && m.x === 349 && m.y === 451),
      "paired mouseReleased must land accurately on 698x902 viewport coordinates",
    );
  });

  test("HumanInputLane preempts stale moves, enforces queue cap & stale expiry, and NEVER drops paired pointer_up", async () => {
    let fakeNow = 10_000;
    let preemptCalls = 0;
    const telemetryLog: HumanInputDispatchTelemetry[] = [];
    const executed: string[] = [];

    const lane = new HumanInputLane({
      commandTimeoutMs: 200,
      maxPending: HUMAN_INPUT_QUEUE_MAX_PENDING,
      staleDropAgeMs: HUMAN_INPUT_STALE_DROP_AGE_MS,
      now: () => fakeNow,
      onPreemptPendingMove: () => { preemptCalls += 1; },
      onTelemetry: (ev) => telemetryLog.push(ev),
    });

    // 1. Block head of lane with an active pointer_down.
    let releaseHead!: () => void;
    const headGate = new Promise<void>((r) => { releaseHead = r; });
    const headDown = lane.enqueue({ kind: "pointer_down", button: "left" }, async () => {
      executed.push("head_down");
      await headGate;
    });

    // 2. Enqueue a stale move, then 12 discrete clicks (exceeding maxPending=8), plus a paired pointer_up!
    const staleMove = lane.enqueue({ kind: "pointer_move", button: "left" }, async () => {
      executed.push("stale_move");
    });
    const burstPromises: Array<Promise<unknown>> = [];
    for (let i = 0; i < 12; i += 1) {
      burstPromises.push(
        lane.enqueue({ kind: "pointer_click", button: "left" }, async () => {
          executed.push(`click_${i}`);
        }),
      );
    }
    const pairedUp = lane.enqueue({ kind: "pointer_up", button: "left" }, async () => {
      executed.push("paired_up");
    });

    assert.ok(preemptCalls >= 1, "discrete click must preempt pendingMove");

    // Advance virtual clock beyond HUMAN_INPUT_STALE_DROP_AGE_MS (4000ms) while head is still running.
    fakeNow += HUMAN_INPUT_STALE_DROP_AGE_MS + 500;
    releaseHead();
    await Promise.all([headDown, staleMove, ...burstPromises, pairedUp]);

    const stats = lane.getStats();
    assert.equal(executed.includes("stale_move"), false, "queued pointer_move must be preempted");
    assert.equal(executed.includes("paired_up"), true, "paired pointer_up MUST NEVER be dropped for overflow or staleness");
    assert.ok(stats.totalDroppedOverflow >= 4, `overflow burst must drop excess queued clicks (got ${stats.totalDroppedOverflow})`);
    assert.ok(stats.totalDroppedStale >= 1, `expired queued clicks must be dropped on stale age (got ${stats.totalDroppedStale})`);
    assert.equal(stats.heldButtons.length, 0, "heldButtons must be clean after paired_up");
    assert.ok(telemetryLog.some((e) => e.dropped === true), "dropped entries must emit telemetry");
  });

  test("agentWorking -> agentHandoff immediately flushes 698x902 viewport BEFORE click, and direct takeover flushes BEFORE dispatchInput", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "hp-b17-viewport-"));
    const pool = new ViewportOrderFakePool();
    let spaceChanges = 0;
    const engine = new AiBrowserEngine({
      pool: pool as unknown as CdpBrowserPool,
      profileRoot: join(dir, "profile"),
      hooks: { onSpaceChanged: () => { spaceChanges += 1; } },
    });
    t.after(() => {
      engine.shutdown();
      rmSync(dir, { recursive: true, force: true });
    });

    // Scenario A: agentWorking (1280x820) defers stage viewport 698x902 -> agentHandoff flushes IMMEDIATELY before click
    const openA = await engine.act({ op: "open", url: "https://pocket.example.com/challenge", agentKey: "agent-a", explicitCreate: true });
    assert.equal(openA.ok, true);
    const sessA = engine.getActiveSession(openA.spaceId, "p1") as unknown as ViewportOrderFakeSession;
    assert.equal(sessA.viewportW, 1280);
    assert.equal(sessA.viewportH, 820);

    await engine.dispatchPortalInput(openA.spaceId, { type: "viewport", width: 698, height: 902, dpr: 2 });
    assert.equal(sessA.viewportW, 1280, "viewport must remain deferred during agentWorking");

    const ho = await engine.act({ op: "handoff", actor: "agent", agentKey: "agent-a", spaceId: openA.spaceId, reason: "请手动完成页面验证" });
    assert.equal(ho.ownership, "agentHandoff");
    assert.equal(sessA.viewportW, 698, "agentHandoff must immediately flush pendingViewport width=698 before human clicks");
    assert.equal(sessA.viewportH, 902, "agentHandoff must immediately flush pendingViewport height=902 before human clicks");
    assert.equal(sessA.viewportSyncedCount, 1);

    await engine.dispatchPortalInput(openA.spaceId, { type: "pointer", action: "click", nx: 0.5, ny: 0.5, button: "left" });
    assert.deepEqual(sessA.clickedCoords[0], { x: 349, y: 451, viewportW: 698, viewportH: 902 });

    // Scenario B: direct click takeover from agentWorking flushes pendingViewport STRICTLY BEFORE dispatchInput
    const openB = await engine.act({ op: "open", url: "https://pocket.example.com/direct", agentKey: "agent-b", explicitCreate: true });
    const sessB = engine.getActiveSession(openB.spaceId, "p1") as unknown as ViewportOrderFakeSession;
    await engine.dispatchPortalInput(openB.spaceId, { type: "viewport", width: 698, height: 902, dpr: 2 });
    const changesBeforeB = spaceChanges;

    await engine.dispatchPortalInput(openB.spaceId, { type: "pointer", action: "down", nx: 0.5, ny: 0.5, button: "left" });
    assert.equal(sessB.callLog[0]?.op, "setViewport", "setViewport MUST run BEFORE dispatchInput on direct takeover");
    assert.equal(sessB.callLog[1]?.op, "dispatchInput:down");
    assert.deepEqual(sessB.clickedCoords[0], { x: 349, y: 451, viewportW: 698, viewportH: 902 });
    assert.equal(sessB.viewportSyncedCount, 1);
    assert.equal(spaceChanges, changesBeforeB + 1);

    // Scenario C: tryOwnerDelegatedResume hitting live auth gate transitions to agentHandoff AND flushes pendingViewport
    const openC = await engine.act({ op: "open", url: "https://pocket.example.com/auth", agentKey: "agent-c", explicitCreate: true });
    const sessC = engine.getActiveSession(openC.spaceId, "p1") as unknown as ViewportOrderFakeSession;
    await engine.dispatchPortalInput(openC.spaceId, { type: "viewport", width: 698, height: 902, dpr: 2 });
    // Takeover without clearing a newly arrived pending viewport via direct simulated auth-gate check:
    const spMap = (engine as unknown as { spaces: Map<string, { ownership: string; pendingViewport?: { width: number; height: number; dpr?: number } }> }).spaces;
    const spC = spMap.get(openC.spaceId)!;
    spC.ownership = "user";
    spC.pendingViewport = { width: 698, height: 902, dpr: 2 };
    sessC.evalHandler = async () => "检测到人机验证组件，请由用户手动完成";
    const blocked = await engine.act({
      op: "resume",
      actor: "agent",
      agentKey: "agent-c",
      spaceId: openC.spaceId,
      ownerDelegatedResume: true,
    });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.ownership, "agentHandoff");
    assert.equal(sessC.viewportW, 698, "delegated resume auth-gate handoff must also flush pendingViewport");
    assert.equal(sessC.viewportH, 902);

    // Scenario D: timeout during direct takeover still broadcasts ownership change to listeners
    const openD = await engine.act({ op: "open", url: "https://pocket.example.com/slow", agentKey: "agent-d", explicitCreate: true });
    const sessD = engine.getActiveSession(openD.spaceId, "p1") as unknown as ViewportOrderFakeSession;
    sessD.dispatchThrowsTimeout = true;
    const changesBeforeD = spaceChanges;
    await assert.rejects(
      engine.dispatchPortalInput(openD.spaceId, { type: "pointer", action: "down", nx: 0.5, ny: 0.5, button: "left" }),
      HumanInputTimeoutError,
    );
    assert.equal(spaceChanges, changesBeforeD + 1, "ownership transition must still emit even if first click times out");
  });

  test("resolveHumanInputViewport maps against rendered frame during in-flight resize and 1:1 viewport once synced", () => {
    const duringResize = resolveHumanInputViewport({
      hasExplicitViewport: true,
      viewportW: 698,
      viewportH: 902,
      viewportResizeInFlight: true,
      committedViewport: { width: 1280, height: 820 },
      latestFrame: { width: 1280, height: 820, logicalWidth: 1280, logicalHeight: 820 },
      fallbackW: 1280,
      fallbackH: 820,
    });
    assert.deepEqual(duringResize, { width: 1280, height: 820 });

    const afterResize = resolveHumanInputViewport({
      hasExplicitViewport: true,
      viewportW: 698,
      viewportH: 902,
      viewportResizeInFlight: false,
      committedViewport: { width: 698, height: 902 },
      latestFrame: { width: 1396, height: 1804, logicalWidth: 698, logicalHeight: 902 },
      fallbackW: 1280,
      fallbackH: 820,
    });
    assert.deepEqual(afterResize, { width: 698, height: 902 });
  });

  test("QA P1-1: 5s slow Emulation.setDeviceMetricsOverride never stalls first click past HUMAN_VIEWPORT_FLUSH_TIMEOUT_MS and failed resize never overwrites committedViewport", async (t) => {
    assert.equal(HUMAN_VIEWPORT_FLUSH_TIMEOUT_MS, 1_200);

    // Part A: Engine flushPendingViewport is bounded by HUMAN_VIEWPORT_FLUSH_TIMEOUT_MS (never waits 5s)
    const dir = mkdtempSync(join(tmpdir(), "hp-b17-slow-vp-"));
    const pool = new ViewportOrderFakePool();
    const engine = new AiBrowserEngine({ pool: pool as unknown as CdpBrowserPool, profileRoot: join(dir, "profile") });
    t.after(() => {
      engine.shutdown();
      rmSync(dir, { recursive: true, force: true });
    });

    const opened = await engine.act({ op: "open", url: "https://pocket.example.com/slow-resize", agentKey: "agent-vp", explicitCreate: true });
    const sess = engine.getActiveSession(opened.spaceId, "p1") as unknown as ViewportOrderFakeSession;
    sess.setViewportDelayMs = 5_000;
    await engine.dispatchPortalInput(opened.spaceId, { type: "viewport", width: 698, height: 902, dpr: 2 });

    const clickStart = performance.now();
    await engine.dispatchPortalInput(opened.spaceId, { type: "pointer", action: "down", nx: 0.5, ny: 0.5, button: "left" });
    const elapsedMs = performance.now() - clickStart;
    assert.ok(
      elapsedMs >= HUMAN_VIEWPORT_FLUSH_TIMEOUT_MS - 120 && elapsedMs <= HUMAN_VIEWPORT_FLUSH_TIMEOUT_MS + 600,
      `first click must not stall 5s behind slow resize (expected ~${HUMAN_VIEWPORT_FLUSH_TIMEOUT_MS}ms, got ${Math.round(elapsedMs)}ms)`,
    );
    assert.deepEqual(sess.clickedCoords[0], { x: 640, y: 410, viewportW: 1280, viewportH: 820 }, "timed-out resize must click against currently rendered 1280x820 frame");
    assert.equal(sess.viewportSyncedCount, 0, "timed-out viewport flush must not falsely report viewportSynced");

    // Part B: Real CdpSession failed Emulation.setDeviceMetricsOverride must preserve original committedViewport (1280x820)
    const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await once(server, "listening");
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    let failResize = false;
    server.on("connection", (ws) => {
      ws.on("message", (raw) => {
        const msg = JSON.parse(String(raw)) as { id: number; method: string };
        if (failResize && msg.method === "Emulation.setDeviceMetricsOverride") {
          ws.send(JSON.stringify({ id: msg.id, error: { code: -32000, message: "Target crashed during resize" } }));
          return;
        }
        ws.send(JSON.stringify({ id: msg.id, result: {} }));
      });
    });
    const cdpSess = new CdpSession("ptl-aib-fail-vp", "tgt-fail-vp", "https://pocket.example.com", undefined, false, { width: 1280, height: 820, dpr: 1 });
    t.after(() => {
      cdpSess.close();
      for (const ws of server.clients) ws.terminate();
      server.close();
    });
    await cdpSess.connect(`ws://127.0.0.1:${addr.port}`, { skipInitialNavigate: true });
    assert.deepEqual(cdpSess.getCommittedViewport(), { width: 1280, height: 820 });

    failResize = true;
    await cdpSess.setViewport(698, 902, 2);
    assert.deepEqual(cdpSess.getCommittedViewport(), { width: 1280, height: 820 }, "failed setViewport must NEVER overwrite committedViewport");
    assert.equal(cdpSess.viewportW, 1280);
    assert.equal(cdpSess.viewportH, 820);
  });

  test("QA P1-2: 3.2s slow activeCapture aborts timed-out click cleanly with ZERO ghost mousePressed after capture finishes", async (t) => {
    const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await once(server, "listening");
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");

    const timers: NodeJS.Timeout[] = [];
    const mouseEvents: Array<{ type: string; x: number; y: number }> = [];
    let captureStartedResolve!: () => void;
    const captureStarted = new Promise<void>((r) => { captureStartedResolve = r; });

    server.on("connection", (ws) => {
      ws.on("message", (raw) => {
        const msg = JSON.parse(String(raw)) as { id: number; method: string; params?: Record<string, unknown> };
        if (msg.method === "Page.captureScreenshot") {
          captureStartedResolve();
          const delayed = setTimeout(() => {
            if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ id: msg.id, result: { data: "AA==" } }));
          }, 3_200);
          delayed.unref?.();
          timers.push(delayed);
          return;
        }
        if (msg.method === "Input.dispatchMouseEvent") {
          const p = (msg.params ?? {}) as { type: string; x: number; y: number };
          mouseEvents.push({ type: p.type, x: p.x, y: p.y });
        }
        ws.send(JSON.stringify({ id: msg.id, result: {} }));
      });
    });

    const sess = new CdpSession("ptl-aib-ghost", "tgt-ghost", "https://pocket.example.com", undefined, false, { width: 698, height: 902, dpr: 2 });
    t.after(() => {
      for (const timer of timers) clearTimeout(timer);
      sess.close();
      for (const ws of server.clients) ws.terminate();
      server.close();
    });

    await sess.connect(`ws://127.0.0.1:${addr.port}`, { skipInitialNavigate: true });
    const slowCapture = sess.capturePng();
    await captureStarted;

    const start = performance.now();
    await assert.rejects(
      sess.dispatchInput({ type: "pointer", action: "down", nx: 0.5, ny: 0.5, button: "left" }),
      HumanInputTimeoutError,
    );
    const timeoutElapsed = performance.now() - start;
    assert.ok(timeoutElapsed <= HUMAN_INPUT_CDP_TIMEOUT_MS + 600, `must time out near 2.5s (got ${Math.round(timeoutElapsed)}ms)`);

    // Wait for the 3.2s screenshot to resolve + settle margin, then prove 0 ghost mouse events fired!
    await slowCapture;
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(mouseEvents.length, 0, `timed-out input awaiting slow activeCapture MUST emit 0 ghost CDP mouse events, got: ${JSON.stringify(mouseEvents)}`);
    assert.deepEqual(sess.getHeldInputs().mouseButtons, [], "no stuck mouse button after aborted click");

    // Subsequent fresh click after capture finishes succeeds immediately (< 50ms)
    const freshStart = performance.now();
    await sess.dispatchInput({ type: "pointer", action: "click", nx: 0.5, ny: 0.5, button: "left" });
    const freshElapsed = performance.now() - freshStart;
    assert.ok(freshElapsed < 50, `fresh click after slow capture must complete in < 50ms (got ${freshElapsed.toFixed(1)}ms)`);
    assert.deepEqual(mouseEvents.map((e) => e.type), ["mouseMoved", "mousePressed", "mouseReleased"]);
  });

  test("Round-3 real CdpSession + WebSocketServer: 5s slow Emulation.setDeviceMetricsOverride releases activeCapture at 1.2s so first click succeeds (< 1800ms) at (640, 410)", async (t) => {
    const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await once(server, "listening");
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");

    const timers: NodeJS.Timeout[] = [];
    const mouseEvents: Array<{ type: string; x: number; y: number }> = [];
    let delayEmulation = false;

    server.on("connection", (ws) => {
      ws.on("message", (raw) => {
        const msg = JSON.parse(String(raw)) as { id: number; method: string; params?: Record<string, unknown> };
        if (delayEmulation && msg.method === "Emulation.setDeviceMetricsOverride") {
          const delayed = setTimeout(() => {
            if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ id: msg.id, result: {} }));
          }, 5_000);
          delayed.unref?.();
          timers.push(delayed);
          return;
        }
        if (msg.method === "Input.dispatchMouseEvent") {
          const p = (msg.params ?? {}) as { type: string; x: number; y: number };
          mouseEvents.push({ type: p.type, x: p.x, y: p.y });
        }
        ws.send(JSON.stringify({ id: msg.id, result: {} }));
      });
    });

    const realSess = new CdpSession("ptl-aib-r3", "tgt-r3", "https://pocket.example.com/live", undefined, false, {
      width: 1280,
      height: 820,
      dpr: 1,
    });
    const dir = mkdtempSync(join(tmpdir(), "hp-b17-r3-real-cdp-"));
    const realPool = {
      onPopupCreated: () => () => {},
      onTargetDestroyed: () => () => {},
      resolveBinaryInfo: async () => ({ bin: "mock-chromium", isHeadlessShell: false, profileDir: dir }),
      get: (key: string) => (key === realSess.portalId ? realSess : undefined),
      open: async (key: string) => {
        (realSess as unknown as { portalId: string }).portalId = key;
        return { url: realSess.url, title: realSess.title, targetId: realSess.targetId };
      },
      close: () => realSess.close(),
      closeAll: () => realSess.close(),
      disposeBrowserContext: async () => {},
      shutdown: () => realSess.close(),
    };
    const engine = new AiBrowserEngine({ pool: realPool as unknown as CdpBrowserPool, profileRoot: join(dir, "profile") });

    t.after(() => {
      for (const timer of timers) clearTimeout(timer);
      engine.shutdown();
      realSess.close();
      for (const ws of server.clients) ws.terminate();
      server.close();
      rmSync(dir, { recursive: true, force: true });
    });

    await realSess.connect(`ws://127.0.0.1:${addr.port}`, { skipInitialNavigate: true });
    const opened = await engine.act({ op: "open", url: "https://pocket.example.com/live", agentKey: "agent-r3", explicitCreate: true });
    assert.equal(opened.ok, true);

    // Queue 698x902 during agentWorking, then simulate 5s stalled Emulation.setDeviceMetricsOverride on direct takeover click
    await engine.dispatchPortalInput(opened.spaceId, { type: "viewport", width: 698, height: 902, dpr: 2 });
    delayEmulation = true;

    const clickStart = performance.now();
    let clickErr: unknown = null;
    try {
      await engine.dispatchPortalInput(opened.spaceId, { type: "pointer", action: "down", nx: 0.5, ny: 0.5, button: "left" });
    } catch (err) {
      clickErr = err;
    }
    const elapsedMs = performance.now() - clickStart;

    assert.equal(clickErr, null, `first click behind 5s slow Emulation.setDeviceMetricsOverride must succeed (got ${String(clickErr)})`);
    assert.ok(elapsedMs < 1_800, `first click must finish in < 1800ms instead of 3710ms activeCapture lock (got ${Math.round(elapsedMs)}ms)`);
    assert.deepEqual(realSess.getCommittedViewport(), { width: 1280, height: 820 }, "timed-out resize must preserve committedViewport 1280x820");
    assert.ok(
      mouseEvents.some((e) => e.type === "mousePressed" && e.x === 640 && e.y === 410),
      `mousePressed must land accurately at (640, 410) on currently rendered 1280x820 frame, got: ${JSON.stringify(mouseEvents)}`,
    );
  });
});
