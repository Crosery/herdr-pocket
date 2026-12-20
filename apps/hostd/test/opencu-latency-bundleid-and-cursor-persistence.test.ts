/**
 * Permanent deterministic regression suite covering:
 *  1. OpenCU post-action `onSessionActionCompleted` frame poke (`< 250ms`, `allowDedup: false`,
 *     `sinceNativeSeq: undefined`) while preserving idle `cuLastFrames` cache (`captureCount === 0` when idle)
 *  2. `PortalManager` preserving resolved `existing.windowId` when `snap.windowId === undefined` and
 *     `targetApp` (or its resolved bundleId/appName alias) is unchanged (no spurious `geometryEpoch++`),
 *     while still bumping `geometryEpoch++` on real `targetApp` or `windowId` changes
 *  3. Canonical geometry stability across macOS Retina odd-height frames (`1728×1003`) and PiP
 *     proportional downscales (`960×556`) in both arrival orders without oscillation or black bars
 *  4. macOS `listWindows` real `bundleId` emission + `resolveOpenCuBackgroundWindowId` matching
 *     `targetApp="com.haima.cloudpc"` against `{ appName: "海马云电脑", bundleId: "com.haima.cloudpc" }`
 *     plus `appName` and `title`
 *  5. `ComputerUseEngine` same-app `bundleId`/`appName` alias normalization (never calls `forgetAppBinding`
 *     when alternating `"com.haima.cloudpc"` and `"海马云电脑"`), clean `statusText` on `get_app_state`
 *     error/empty AX, structured visual-mode hints on empty AX & `set_value` failures, and cursor
 *     recording when `windowBounds` is temporarily missing
 *  6. `AiBrowserEngine` virtual cursor persistence across `open`/`navigate`/`reload`/`back`/`forward`/error
 *     while `ownership === "agentWorking"`, immediate clearing on ownership exit, and monotonic
 *     `aiBrowserLastActionAt` stamping in `PortalManager` (unaffected by background `networkCount` churn)
 */
import assert from "node:assert/strict";
import { spawnSync, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { describe, test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { WebSocketServer, type WebSocket as WsSocket } from "ws";
import type {
  BrowserCursorOverlay,
  PortalFramePayload,
  PortalInputAction,
  PortalStreamEvent,
  RemoteWindowInfo,
} from "@herdr-pocket/protocol";
import { AiBrowserEngine } from "../src/aiBrowserEngine.ts";
import {
  ComputerUseEngine,
  OPENCU_EMPTY_AX_VISUAL_HINT,
  OPENCU_SET_VALUE_VISUAL_HINT,
  isEmptyAccessibilityTreeResponse,
} from "../src/computerUseEngine.ts";
import { CdpSession, type CdpBrowserPool } from "../src/portal/cdpBrowser.ts";
import { PortalManager } from "../src/portal/index.ts";
import { OsCaptureDriver } from "../src/portal/osCapture.ts";

const THIS_DIR = resolve(fileURLToPath(import.meta.url), "..");
const HOSTD_ROOT = resolve(THIS_DIR, "..");

function makePngBuffer(width: number, height: number): Buffer {
  const buf = Buffer.alloc(32);
  buf.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  buf.writeUInt32BE(13, 8);
  buf.write("IHDR", 12, "ascii");
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

function makePortalFixture(t: TestContext) {
  const tmp = mkdtempSync(join(tmpdir(), "hp-opencu-portal-reg-"));
  const portalEvents: PortalStreamEvent[] = [];
  const portal = new PortalManager({
    hostId: () => "host-mac",
    getAgents: () => [],
    getTerminals: () => new Map(),
    getFilesOptions: () => ({}),
    getDirectInfo: () => ({ port: null, addrs: [], connectedCount: 0 }),
    hasRemoteViewers: () => true,
    onPortalEvent: (ev) => portalEvents.push(ev),
    stateDir: tmp,
  });
  t.after(() => {
    portal.stop();
    rmSync(tmp, { recursive: true, force: true });
  });
  return { portal, portalEvents, tmp };
}

function makeOpenCuMcpFixture(
  t: TestContext,
  handler: (call: { name: string; arguments: Record<string, unknown> }) => unknown,
) {
  const calls: Array<{ name: string; arguments: Record<string, unknown> }> = [];
  const engine = new ComputerUseEngine({
    runtimeDeps: { platform: "darwin", homeDir: tmpdir(), env: {} },
    enableMacEventSock: false,
    spawnOpenCu() {
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const child = Object.assign(new EventEmitter(), {
        stdin,
        stdout,
        stderr: new PassThrough(),
      });
      let buf = "";
      stdin.on("data", async (chunk: Buffer) => {
        buf += chunk.toString("utf8");
        const lines = buf.split("\n");
        buf = lines.pop() ?? "";
        for (const line of lines) {
          if (!line.trim()) continue;
          const req = JSON.parse(line) as {
            id?: number;
            method: string;
            params?: { name: string; arguments?: Record<string, unknown> };
          };
          if (req.id === undefined) continue;
          let result: unknown = {};
          if (req.method === "initialize") {
            result = {
              protocolVersion: "2024-11-05",
              serverInfo: { name: "mock-opencu", version: "0.9.2" },
              capabilities: { tools: {} },
            };
          } else if (req.method === "tools/list") {
            result = { tools: [] };
          } else if (req.method === "tools/call" && req.params) {
            const call = { name: req.params.name, arguments: req.params.arguments ?? {} };
            calls.push(call);
            result = await handler(call);
          }
          stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result }) + "\n");
        }
      });
      stdin.on("finish", () => {
        stdout.end();
        child.emit("exit", 0);
      });
      return child as unknown as ChildProcess;
    },
  });
  t.after(() => engine.shutdown());
  return { engine, calls };
}

describe("1. OpenCU post-action poke latency (<250ms) with idle cuLastFrames cache preservation", () => {
  test("preserves idle cuLastFrames cache (captureCount === 0), invalidates & pokes fresh frame (<250ms, allowDedup=false, sinceNativeSeq=undefined) after write action without screenshot", async (t) => {
    const { portal } = makePortalFixture(t);
    let captureCount = 0;
    const captureOptsSeen: Array<{ sinceNativeSeq?: string; freshSinceMs?: number }> = [];
    const capDriver = (
      portal as unknown as {
        capture: {
          captureWindow: (
            win: string,
            opts?: { sinceNativeSeq?: string; freshSinceMs?: number },
          ) => Promise<{ mime: "image/jpeg"; data: string; width: number; height: number; nativeSeq?: string } | null>;
          checkPermissionNote: () => Promise<string | null>;
        };
      }
    ).capture;
    capDriver.captureWindow = async (_win, opts) => {
      captureCount += 1;
      captureOptsSeen.push({ sinceNativeSeq: opts?.sinceNativeSeq, freshSinceMs: opts?.freshSinceMs });
      return {
        mime: "image/jpeg",
        // Intentionally constant payload to prove post-action poke uses allowDedup=false!
        data: "ZmFrZS1wb3N0LWFjdGlvbi1mcmFtZQ==",
        width: 960,
        height: 556,
        nativeSeq: `seq-${captureCount}`,
      };
    };
    capDriver.checkPermissionNote = async () => null;

    let hooks!: {
      onSessionChanged: (snap: Record<string, unknown>) => void;
      onSessionFrame: (
        sid: string,
        frame: { mime: "image/png"; data: string; width: number; height: number; at: number },
      ) => void;
      onSessionActionCompleted?: (
        sid: string,
        info: { tool: string; hadScreenshot: boolean; at: number },
      ) => void;
      onSessionClosed: (sid: string) => void;
    };
    portal.bindComputerUseEngine({
      setHooks: (h: typeof hooks) => {
        hooks = h;
      },
      dispatchPortalInput: async () => ({ handled: false, targetWindowId: "win-101" }),
      captureAndroidFrame: async () => null,
    } as never);

    const now = Date.now();
    hooks.onSessionChanged({
      sessionId: "s-poke",
      portalId: "ptl-cu-s-poke",
      platform: "macos",
      mode: "background",
      ownership: "agentWorking",
      targetApp: "Notes",
      windowId: "win-101",
      createdAt: now,
      updatedAt: now,
      upstreamVersion: "0.9.2",
      upstreamRepoUrl: "https://example.invalid/opencu",
    });

    // Push fresh OpenCU Retina frame
    hooks.onSessionFrame("s-poke", {
      mime: "image/png",
      data: makePngBuffer(1728, 1003).toString("base64"),
      width: 1728,
      height: 1003,
      at: Date.now(),
    });

    // Idle read MUST serve cached OpenCU frame with ZERO osCapture calls
    const idleCap = await portal.captureFrame("ptl-cu-s-poke");
    assert.equal(captureCount, 0, "idle captureFrame must preserve cuLastFrames cache");
    assert.equal(idleCap.frame?.width, 1728);

    // Write action that ALREADY included a fresh screenshot must NOT invalidate cuLastFrames
    hooks.onSessionActionCompleted?.("s-poke", {
      tool: "click",
      hadScreenshot: true,
      at: Date.now(),
    });
    await portal.captureFrame("ptl-cu-s-poke");
    assert.equal(captureCount, 0, "hadScreenshot=true must keep fresh OpenCU frame cached");

    // Subscribe a live watcher (slow 1 FPS so watcher loop won't fire within 250ms; only post-action poke delivers!)
    const receivedFrames: Array<{ seq: number; width: number; receivedAt: number }> = [];
    const unsub = portal.subscribe(
      "stream-poke-1",
      { portalId: "ptl-cu-s-poke", fps: 1, maxWidth: 960, quality: 72 },
      (ev) => {
        if (ev.kind === "portal_frame") {
          receivedFrames.push({ seq: ev.seq, width: ev.width, receivedAt: Date.now() });
        }
      },
    );
    t.after(unsub);

    // Wait for subscribe's opening cached OpenCU frame (1728x1003) to flush first (still 0 osCapture calls!)
    const initDeadline = Date.now() + 200;
    while (receivedFrames.length === 0 && Date.now() < initDeadline) {
      await new Promise((r) => setTimeout(r, 5));
    }
    assert.equal(receivedFrames.length, 1, "initial subscribe should deliver cached OpenCU frame");
    assert.equal(receivedFrames[0]!.width, 1728);
    assert.equal(captureCount, 0, "initial idle subscribe must not trigger redundant osCapture");

    // Seed watcher's lastNativeSeq to verify post-action poke clears `sinceNativeSeq: undefined`
    const watcher = (
      portal as unknown as { streamWatchers: Map<string, { lastNativeSeq?: string }> }
    ).streamWatchers.get("stream-poke-1")!;
    watcher.lastNativeSeq = "stale-seq-99";
    const beforeCount = receivedFrames.length;
    const tAction = Date.now();

    hooks.onSessionActionCompleted?.("s-poke", {
      tool: "click",
      hadScreenshot: false,
      at: tAction,
    });

    // Wait up to 240ms for the post-action poke frame (width=960 from live osCapture)
    const deadline = tAction + 240;
    while (receivedFrames.length <= beforeCount && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }

    assert.ok(
      receivedFrames.length > beforeCount,
      "post-action poke must deliver fresh frame within < 250ms after write action without screenshot",
    );
    const firstPokeFrame = receivedFrames[beforeCount]!;
    assert.equal(firstPokeFrame.width, 960, "post-action poke must deliver freshly captured osCapture frame");
    assert.ok(
      firstPokeFrame.receivedAt - tAction < 250,
      `expected < 250ms frame latency, got ${firstPokeFrame.receivedAt - tAction}ms`,
    );
    assert.equal(
      captureOptsSeen.some((o) => o.sinceNativeSeq === undefined && typeof o.freshSinceMs === "number" && o.freshSinceMs >= tAction),
      true,
      "post-action poke must pass sinceNativeSeq: undefined AND freshSinceMs >= actionAt to trigger SCScreenshotManager fallback on stale SCStream",
    );

    // Second back-to-back write action with IDENTICAL frame bytes must ALSO deliver (proving allowDedup=false!)
    const countBeforeSecond = receivedFrames.length;
    const tAction2 = Date.now();
    hooks.onSessionActionCompleted?.("s-poke", {
      tool: "press_key",
      hadScreenshot: false,
      at: tAction2,
    });
    const deadline2 = tAction2 + 240;
    while (receivedFrames.length <= countBeforeSecond && Date.now() < deadline2) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.ok(
      receivedFrames.length > countBeforeSecond,
      "second post-action poke with identical bytes must deliver immediately via allowDedup=false",
    );
  });
});

describe("2. windowId preservation on undefined snap + 960x556 vs 1728x1003 canonical geometry stability", () => {
  test("preserves resolved windowId when snap.windowId is undefined & targetApp unchanged, and bumps geometryEpoch on real app/window switches", async (t) => {
    const { portal } = makePortalFixture(t);
    const capDriver = (
      portal as unknown as {
        capture: {
          listWindows: () => Promise<RemoteWindowInfo[]>;
          captureWindow: () => Promise<{ mime: "image/jpeg"; data: string; width: number; height: number } | null>;
          checkPermissionNote: () => Promise<string | null>;
        };
      }
    ).capture;
    capDriver.listWindows = async () => [
      {
        id: "8812",
        appName: "海马云电脑",
        bundleId: "com.haima.cloudpc",
        title: "海马云电脑 · 云桌面",
        bounds: { x: 0, y: 0, width: 864, height: 502 },
      },
    ];
    capDriver.captureWindow = async () => ({
      mime: "image/jpeg",
      data: "ZmFrZQ==",
      width: 960,
      height: 556,
    });
    capDriver.checkPermissionNote = async () => null;

    let hooks!: {
      onSessionChanged: (snap: Record<string, unknown>) => void;
      onSessionFrame: (
        sid: string,
        frame: { mime: "image/png"; data: string; width: number; height: number; at: number },
      ) => void;
      onSessionClosed: (sid: string) => void;
    };
    portal.bindComputerUseEngine({
      setHooks: (h: typeof hooks) => {
        hooks = h;
      },
      dispatchPortalInput: async () => ({ handled: false }),
      captureAndroidFrame: async () => null,
    } as never);

    const now = Date.now();
    hooks.onSessionChanged({
      sessionId: "s-haima",
      portalId: "ptl-cu-s-haima",
      platform: "macos",
      mode: "background",
      ownership: "agentWorking",
      targetApp: "com.haima.cloudpc",
      createdAt: now,
      updatedAt: now,
      upstreamVersion: "0.9.2",
      upstreamRepoUrl: "https://example.invalid/opencu",
    });

    // Resolve background windowId via bundleId match ("com.haima.cloudpc" -> "8812")
    const firstCap = await portal.captureFrame("ptl-cu-s-haima");
    assert.ok(firstCap.frame);
    const resolvedItem = portal.listPortals().find((p) => p.id === "ptl-cu-s-haima")!;
    assert.equal(resolvedItem.windowId, "8812", "bundleId targetApp must resolve matching macOS windowId");

    // Push OpenCU Retina 1728x1003 frame so cuLastFrames is populated
    hooks.onSessionFrame("s-haima", {
      mime: "image/png",
      data: makePngBuffer(1728, 1003).toString("base64"),
      width: 1728,
      height: 1003,
      at: Date.now(),
    });
    const epochBefore = resolvedItem.geometryEpoch!;
    const lastFrames = (portal as unknown as { cuLastFrames: Map<string, unknown> }).cuLastFrames;
    assert.equal(lastFrames.has("ptl-cu-s-haima"), true);

    // Subsequent onSessionChanged omitting snap.windowId with same targetApp OR localized alias "海马云电脑"
    hooks.onSessionChanged({
      sessionId: "s-haima",
      portalId: "ptl-cu-s-haima",
      platform: "macos",
      mode: "background",
      ownership: "agentWorking",
      targetApp: "海马云电脑",
      windowId: undefined,
      createdAt: now,
      updatedAt: Date.now(),
      upstreamVersion: "0.9.2",
      upstreamRepoUrl: "https://example.invalid/opencu",
    });
    const afterSameApp = portal.listPortals().find((p) => p.id === "ptl-cu-s-haima")!;
    assert.equal(afterSameApp.windowId, "8812", "must preserve resolved windowId when snap.windowId is undefined for same app");
    assert.equal(afterSameApp.computerUse?.windowId, "8812");
    assert.equal(afterSameApp.geometryEpoch, epochBefore, "must NOT bump geometryEpoch when windowId is preserved");
    assert.equal(lastFrames.has("ptl-cu-s-haima"), true, "must NOT wipe cuLastFrames when windowId is preserved");

    // Explicit window switch ("8812" -> "win-202") MUST still bump geometryEpoch & clear cuLastFrames
    hooks.onSessionChanged({
      sessionId: "s-haima",
      portalId: "ptl-cu-s-haima",
      platform: "macos",
      mode: "background",
      ownership: "agentWorking",
      targetApp: "海马云电脑",
      windowId: "win-202",
      createdAt: now,
      updatedAt: Date.now(),
      upstreamVersion: "0.9.2",
      upstreamRepoUrl: "https://example.invalid/opencu",
    });
    const afterExplicitSwitch = portal.listPortals().find((p) => p.id === "ptl-cu-s-haima")!;
    assert.equal(afterExplicitSwitch.windowId, "win-202");
    assert.ok(afterExplicitSwitch.geometryEpoch! > epochBefore, "explicit windowId switch must bump geometryEpoch");
    assert.equal(lastFrames.has("ptl-cu-s-haima"), false, "explicit windowId switch must clear stale cuLastFrames");

    // Switching to a genuinely DIFFERENT targetApp with undefined windowId MUST clear windowId & bump geometryEpoch
    const epochBeforeAppSwitch = afterExplicitSwitch.geometryEpoch!;
    hooks.onSessionChanged({
      sessionId: "s-haima",
      portalId: "ptl-cu-s-haima",
      platform: "macos",
      mode: "background",
      ownership: "agentWorking",
      targetApp: "Safari",
      windowId: undefined,
      createdAt: now,
      updatedAt: Date.now(),
      upstreamVersion: "0.9.2",
      upstreamRepoUrl: "https://example.invalid/opencu",
    });
    const afterDifferentApp = portal.listPortals().find((p) => p.id === "ptl-cu-s-haima")!;
    assert.equal(afterDifferentApp.windowId, undefined, "switching to a different app must clear previous windowId");
    assert.ok(afterDifferentApp.geometryEpoch! > epochBeforeAppSwitch, "switching to a different app must bump geometryEpoch");
  });

  test("applyCanonicalFrameGeometry keeps canonical logical geometry stable across Retina 1728x1003 and PiP 960x556 downscales in both orders", async (t) => {
    const { portal } = makePortalFixture(t);
    const capDriver = (
      portal as unknown as {
        capture: {
          captureWindow: () => Promise<{ mime: "image/jpeg"; data: string; width: number; height: number } | null>;
          checkPermissionNote: () => Promise<string | null>;
        };
      }
    ).capture;
    let nextOsDims = { width: 960, height: 556 };
    capDriver.captureWindow = async () => ({
      mime: "image/jpeg",
      data: "ZmFrZQ==",
      width: nextOsDims.width,
      height: nextOsDims.height,
    });
    capDriver.checkPermissionNote = async () => null;

    let hooks!: {
      onSessionChanged: (snap: Record<string, unknown>) => void;
      onSessionFrame: (
        sid: string,
        frame: { mime: "image/png"; data: string; width: number; height: number; at: number },
      ) => void;
    };
    portal.bindComputerUseEngine({
      setHooks: (h: typeof hooks) => {
        hooks = h;
      },
      dispatchPortalInput: async () => ({ handled: false }),
      captureAndroidFrame: async () => null,
    } as never);

    const now = Date.now();
    hooks.onSessionChanged({
      sessionId: "s-geom",
      portalId: "ptl-cu-s-geom",
      platform: "macos",
      mode: "background",
      ownership: "agentWorking",
      targetApp: "CloudPC",
      windowId: "win-500",
      createdAt: now,
      updatedAt: now,
      upstreamVersion: "0.9.2",
      upstreamRepoUrl: "https://example.invalid/opencu",
    });

    // Order A: OpenCU Retina odd-height 1728x1003 -> osCapture PiP maxWidth=960 (960x556 without bounds)
    hooks.onSessionFrame("s-geom", {
      mime: "image/png",
      data: makePngBuffer(1728, 1003).toString("base64"),
      width: 1728,
      height: 1003,
      at: Date.now(),
    });
    const itemA1 = portal.listPortals().find((p) => p.id === "ptl-cu-s-geom")!;
    assert.equal(itemA1.logicalWidth, 864);
    assert.equal(itemA1.logicalHeight, 502);
    assert.equal(itemA1.displayScale, 2);

    // Expire cached OpenCU frame so osCapture runs at 960x556
    const lastFrames = (portal as unknown as { cuLastFrames: Map<string, { at: number }> }).cuLastFrames;
    lastFrames.get("ptl-cu-s-geom")!.at = Date.now() - 10_000;
    const osDownscaled = await portal.captureFrame("ptl-cu-s-geom");
    assert.equal(osDownscaled.frame?.width, 960);
    assert.equal(osDownscaled.frame?.height, 556);
    assert.equal(osDownscaled.frame?.logicalWidth, 864, "proportional 960x556 downscale must preserve canonical logicalWidth=864");
    assert.equal(osDownscaled.frame?.logicalHeight, 502, "proportional 960x556 downscale must preserve canonical logicalHeight=502");
    assert.equal(osDownscaled.frame?.displayScale, 2);

    // Order B: Genuine window resize (aspect changes from 1.72 landscape -> 0.67 portrait) must adopt new dims
    nextOsDims = { width: 480, height: 720 };
    const resized = await portal.captureFrame("ptl-cu-s-geom");
    assert.equal(resized.frame?.logicalWidth, 480);
    assert.equal(resized.frame?.logicalHeight, 720);
  });
});

describe("3. macOS Swift bundleId emission + resolveOpenCuBackgroundWindowId matching + ComputerUseEngine alias/visual hints/cursor", () => {
  test("osCapture.ts macOS Swift listWindows emits bundleId via NSRunningApplication and resolveOpenCuBackgroundWindowId matches bundleId, appName, and title", async (t) => {
    const osCapSrc = readFileSync(resolve(HOSTD_ROOT, "src/portal/osCapture.ts"), "utf8");
    assert.match(
      osCapSrc,
      /NSRunningApplication\(processIdentifier:\s*pid_t\(pid\)\)\?\.bundleIdentifier/,
      "macOS Swift listWindows must resolve bundleId via NSRunningApplication",
    );
    assert.match(osCapSrc, /entry\["bundleId"\]\s*=\s*bundleId/);

    const { portal } = makePortalFixture(t);
    const capDriver = (
      portal as unknown as {
        capture: { listWindows: () => Promise<RemoteWindowInfo[]> };
      }
    ).capture;
    capDriver.listWindows = async () => [
      { id: "screen:0", appName: "macOS 桌面", title: "主屏幕", isScreen: true },
      {
        id: "7001",
        appName: "OtherBigApp",
        bundleId: "com.other.big",
        title: "Workspace",
        bounds: { x: 0, y: 0, width: 1920, height: 1080 },
      },
      {
        id: "8812",
        appName: "海马云电脑",
        bundleId: "com.haima.cloudpc",
        title: "云端电竞主机 - 通道A",
        bounds: { x: 40, y: 40, width: 1280, height: 800 },
      },
    ];

    const resolveBg = (
      portal as unknown as {
        resolveOpenCuBackgroundWindowId: (targetApp: string) => Promise<string | undefined>;
      }
    ).resolveOpenCuBackgroundWindowId.bind(portal);

    assert.equal(await resolveBg("com.haima.cloudpc"), "8812", "exact bundleId must match");
    assert.equal(await resolveBg("COM.HAIMA.CLOUDPC"), "8812", "case-insensitive bundleId must match");
    assert.equal(await resolveBg("海马云电脑"), "8812", "localized appName must match");
    assert.equal(await resolveBg("云端电竞主机"), "8812", "window title must match");
  });

  test("ComputerUseEngine normalizes com.haima.cloudpc <-> 海马云电脑 aliases without forgetting binding, updates statusText on error/empty AX, emits visual hints, and keeps cursor without windowBounds", async (t) => {
    const snapshots: Array<{ targetApp?: string; statusText?: string; cursor?: BrowserCursorOverlay }> = [];
    const completedActions: Array<{ tool: string; hadScreenshot: boolean }> = [];
    let failGetAppState = false;

    const { engine, calls } = makeOpenCuMcpFixture(t, (call) => {
      if (call.name === "list_apps") {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify([
                { name: "海马云电脑", bundleId: "com.haima.cloudpc" },
                { name: "Notes", bundleId: "com.apple.Notes" },
              ]),
            },
          ],
        };
      }
      if (call.name === "get_app_state") {
        if (failGetAppState) {
          return {
            isError: true,
            content: [{ type: "text", text: "AX_UNAVAILABLE: could not read accessibility hierarchy" }],
          };
        }
        return {
          content: [
            {
              type: "text",
              text: 'App: 海马云电脑 (com.haima.cloudpc)\nAXApplication\n  AXWindow "海马云电脑"',
            },
          ],
          _meta: {
            "opencu/app": { name: "海马云电脑", bundleId: "com.haima.cloudpc" },
          },
        };
      }
      if (call.name === "set_value") {
        return {
          isError: true,
          content: [{ type: "text", text: "ELEMENT_NOT_FOUND: cannot set_value on Metal canvas" }],
        };
      }
      return {
        content: [{ type: "text", text: "ok" }],
      };
    });

    engine.setHooks({
      onSessionChanged: (snap) => {
        snapshots.push({ targetApp: snap.targetApp, statusText: snap.statusText, cursor: snap.cursor });
      },
      onSessionActionCompleted: (_sid, info) => {
        completedActions.push({ tool: info.tool, hadScreenshot: info.hadScreenshot });
      },
    });

    // 1. list_apps registers alias pair ("海马云电脑" <-> "com.haima.cloudpc")
    const listRes = await engine.act({ tool: "list_apps", args: {}, agentKey: "host-mac/hc:haima" });
    assert.equal(listRes.ok, true);

    // 2. get_app_state on com.haima.cloudpc returns empty AX -> visual-mode hint + non-frozen statusText
    const obs = await engine.act({
      tool: "get_app_state",
      args: { app: "com.haima.cloudpc" },
      agentKey: "host-mac/hc:haima",
    });
    assert.equal(obs.ok, true);
    assert.equal(
      isEmptyAccessibilityTreeResponse([{ type: "text", text: 'AXApplication\n  AXWindow "海马云电脑"' }]),
      true,
    );
    const obsText = (obs.content ?? []).map((c) => c.text ?? "").join("\n");
    assert.ok(obsText.includes("includeScreenshot"), "empty AX must guide model to pass includeScreenshot: true");
    assert.ok(obsText.includes("(x, y)"), "empty AX must guide model to visual (x, y) actions");
    assert.ok(obsText.includes("AI 浏览器"), "empty AX hint must mention AI Browser alternative");
    assert.notEqual(
      snapshots[snapshots.length - 1]?.statusText,
      "读取界面状态",
      "statusText must not stay frozen on 读取界面状态 after empty AX get_app_state",
    );

    // 3. Alternate "海马云电脑" and "com.haima.cloudpc" + omitted-app press_key/type_text -> NEVER forgets binding!
    const clk1 = await engine.act({
      tool: "click",
      args: { app: "海马云电脑", x: 320, y: 240 },
      sessionId: obs.sessionId,
    });
    assert.equal(clk1.ok, true);

    const key1 = await engine.act({
      tool: "press_key",
      args: { key: "Return" },
      sessionId: obs.sessionId,
    });
    assert.equal(key1.ok, true, "omitted app after alias alternation must remain bound (never forgetAppBinding)");

    const clk2 = await engine.act({
      tool: "click",
      args: { app: "com.haima.cloudpc", x: 450, y: 300 },
      sessionId: obs.sessionId,
    });
    assert.equal(clk2.ok, true);
    assert.ok(
      completedActions.some((a) => a.tool === "click" && a.hadScreenshot === false),
      "click without screenshot must invoke onSessionActionCompleted(hadScreenshot: false)",
    );
    assert.ok(
      completedActions.some((a) => a.tool === "press_key" && a.hadScreenshot === false),
      "press_key without screenshot must invoke onSessionActionCompleted(hadScreenshot: false)",
    );

    // 4. Cursor recording when windowBounds is temporarily missing but screenshot dims / lastFrame exist
    const internalSess = (
      engine as unknown as {
        sessionsById: Map<
          string,
          {
            windowBounds?: { x: number; y: number; width: number; height: number };
            lastFrame?: { mime: "image/png"; data: string; width: number; height: number; at: number };
            cursor?: BrowserCursorOverlay;
          }
        >;
      }
    ).sessionsById.get(obs.sessionId)!;
    internalSess.windowBounds = undefined;
    internalSess.lastFrame = {
      mime: "image/png",
      data: makePngBuffer(1728, 1003).toString("base64"),
      width: 1728,
      height: 1003,
      at: Date.now(),
    };
    const clkWithLastFrame = await engine.act({
      tool: "click",
      args: { app: "com.haima.cloudpc", x: 864, y: 501 },
      sessionId: obs.sessionId,
    });
    assert.equal(clkWithLastFrame.ok, true);
    assert.ok(
      clkWithLastFrame.cursor && Number.isFinite(clkWithLastFrame.cursor.x),
      "must still record cursor using lastFrame dims even when windowBounds is temporarily missing",
    );

    // Companion event without ev.window must also record cursor using fallback dims & fire onSessionActionCompleted on action_done
    const beforeDoneCount = completedActions.length;
    engine.ingestCompanionEvent(obs.sessionId, {
      event: "action_done",
      app: { name: "海马云电脑", bundleId: "com.haima.cloudpc" },
      action: { kind: "click", point: { x: 432, y: 250 } },
      ts: Date.now(),
    });
    assert.ok(internalSess.cursor, "companion event without ev.window must still record cursor from lastFrame dims");
    assert.ok(
      completedActions.length > beforeDoneCount,
      "companion action_done event must fire onSessionActionCompleted",
    );

    // 5. set_value failure returns structured visual-mode guidance hint
    const svRes = await engine.act({
      tool: "set_value",
      args: { app: "com.haima.cloudpc", element: "search", value: "demo" },
      sessionId: obs.sessionId,
    });
    assert.equal(svRes.ok, false);
    const svContent = (svRes.content ?? []).map((c) => c.text ?? "").join("\n");
    assert.ok(svContent.includes("includeScreenshot"), "set_value failure content must carry visual-mode hint");
    assert.ok(
      svRes.errorMessage?.includes(OPENCU_SET_VALUE_VISUAL_HINT),
      "set_value failure errorMessage must carry OPENCU_SET_VALUE_VISUAL_HINT",
    );

    // 6. get_app_state error MUST update statusText cleanly (never freeze on 读取界面状态)
    failGetAppState = true;
    const errObs = await engine.act({
      tool: "get_app_state",
      args: { app: "com.haima.cloudpc" },
      sessionId: obs.sessionId,
    });
    assert.equal(errObs.ok, false);
    assert.notEqual(
      snapshots[snapshots.length - 1]?.statusText,
      "读取界面状态",
      "get_app_state error must clear 读取界面状态 and set a failure statusText",
    );
    assert.ok(OPENCU_EMPTY_AX_VISUAL_HINT.includes("includeScreenshot"));
    assert.ok(calls.length >= 6);
  });
});

describe("4. AI Browser cursor persistence across open/navigate/reload/back/forward & monotonic aiBrowserLastActionAt", () => {
  class PersistentCursorFakeSession {
    readonly portalId: string;
    readonly targetId: string;
    viewportW = 1280;
    viewportH = 820;
    url: string;
    title: string;
    canGoBack = true;
    canGoForward = true;
    closed = false;
    networkCount = 0;
    cursorOverlay: BrowserCursorOverlay | null = null;
    private netListeners = new Set<() => void>();

    constructor(portalId: string, targetId: string, url: string) {
      this.portalId = portalId;
      this.targetId = targetId;
      this.url = url;
      this.title = `Title:${url}`;
    }

    onNetworkChange(cb: () => void): () => void {
      this.netListeners.add(cb);
      return () => this.netListeners.delete(cb);
    }

    bumpBackgroundNetwork(): void {
      this.networkCount += 1;
      for (const cb of this.netListeners) cb();
    }

    getLatestFrame() {
      return null;
    }

    getDialog() {
      return null;
    }

    setCursorOverlay(cursor: BrowserCursorOverlay | null): void {
      this.cursorOverlay = cursor;
    }

    getCursorOverlay(): BrowserCursorOverlay | null {
      return this.cursorOverlay;
    }

    getNetworkCount(): number {
      return this.networkCount;
    }

    listNetwork() {
      return [];
    }

    async refreshNavState(): Promise<void> {}

    async navigateTo(nextUrl: string): Promise<{ url: string; title: string }> {
      this.url = nextUrl;
      this.title = `Title:${nextUrl}`;
      return { url: this.url, title: this.title };
    }

    async reload(): Promise<{ url: string; title: string }> {
      return { url: this.url, title: this.title };
    }

    async goBackOrForward(dir: "back" | "forward"): Promise<{ url: string; title: string }> {
      this.url = dir === "back" ? "https://example.com/step-1" : "https://example.com/step-2";
      this.title = `Title:${this.url}`;
      return { url: this.url, title: this.title };
    }

    async captureThumbnail(): Promise<string | null> {
      return null;
    }

    async captureOnce() {
      return null;
    }

    async evalJson<T = unknown>(): Promise<T> {
      return 0 as T;
    }

    async wheelAt(): Promise<void> {}

    async dispatchInput(_input: PortalInputAction): Promise<{ url?: string; title?: string }> {
      return { url: this.url, title: this.title };
    }

    close(): void {
      this.closed = true;
      this.netListeners.clear();
    }
  }

  class PersistentCursorFakePool {
    sessions = new Map<string, PersistentCursorFakeSession>();
    private seq = 1;

    onPopupCreated(): () => void {
      return () => {};
    }

    onTargetDestroyed(): () => void {
      return () => {};
    }

    async resolveBinaryInfo() {
      return { bin: "/fake/chrome", isHeadlessShell: true, profileDir: "/fake/profile" };
    }

    get(portalId: string): PersistentCursorFakeSession | undefined {
      const s = this.sessions.get(portalId);
      return s && !s.closed ? s : undefined;
    }

    async open(portalId: string, url: string) {
      const existing = this.get(portalId);
      if (existing) return { url: existing.url, title: existing.title, targetId: existing.targetId };
      const targetId = `tgt-${this.seq++}`;
      const sess = new PersistentCursorFakeSession(portalId, targetId, url);
      this.sessions.set(portalId, sess);
      return { url: sess.url, title: sess.title, targetId };
    }

    close(portalId: string): void {
      this.sessions.get(portalId)?.close();
      this.sessions.delete(portalId);
    }

    closeAll(): void {
      for (const s of this.sessions.values()) s.close();
      this.sessions.clear();
    }

    shutdown(): void {
      this.closeAll();
    }
  }

  test("preserves virtual cursor across open/navigate/reload/back/forward while agentWorking, clears on takeover, and stamps aiBrowserLastActionAt only on genuine AI actions", async (t) => {
    const { portal, tmp } = makePortalFixture(t);
    const pool = new PersistentCursorFakePool();
    const engine = new AiBrowserEngine({
      pool: pool as unknown as CdpBrowserPool,
      profileRoot: join(tmp, "aib-profiles"),
    });
    portal.bindAiBrowserEngine(engine);

    const open1 = await engine.act({
      op: "open",
      actor: "agent",
      agentKey: "host-mac/hc:a1",
      url: "https://example.com/step-1",
    });
    assert.equal(open1.ok, true);
    const spaceId = open1.spaceId!;
    const portalId = `ptl-aib-${spaceId}`;

    // Immediately after open, virtual cursor must be present at viewport center
    const itemAfterOpen = portal.listPortals().find((p) => p.id === portalId)!;
    assert.ok(itemAfterOpen.aiBrowserCursor, "open while agentWorking must seed virtual cursor");
    assert.equal(itemAfterOpen.aiBrowserCursor.x, 640);
    assert.equal(itemAfterOpen.aiBrowserCursor.y, 410);
    const actionAtOpen = itemAfterOpen.aiBrowserLastActionAt ?? 0;
    assert.ok(actionAtOpen > 0, "PortalManager must stamp aiBrowserLastActionAt on open");

    // Move cursor to (320, 240) via scroll
    const scrolled = await engine.act({
      op: "scroll",
      actor: "agent",
      agentKey: "host-mac/hc:a1",
      spaceId,
      x: 320,
      y: 240,
      deltaY: 180,
      label: "向下滚动",
    });
    assert.equal(scrolled.ok, true);
    const afterScroll = portal.listPortals().find((p) => p.id === portalId)!;
    assert.equal(afterScroll.aiBrowserCursor?.x, 320);
    assert.equal(afterScroll.aiBrowserCursor?.y, 240);
    const actionAtScroll = afterScroll.aiBrowserLastActionAt ?? 0;
    assert.ok(actionAtScroll > actionAtOpen, "scroll must advance aiBrowserLastActionAt");

    // navigate / reload / back / forward MUST preserve (320, 240) instead of wiping cursor = undefined!
    let prevActionAt = actionAtScroll;
    for (const [op, extra] of [
      ["navigate", { url: "https://example.com/step-2" }],
      ["reload", {}],
      ["back", {}],
      ["forward", {}],
    ] as const) {
      const res = await engine.act({
        op,
        actor: "agent",
        agentKey: "host-mac/hc:a1",
        spaceId,
        ...extra,
      });
      assert.equal(res.ok, true, `${op} must succeed`);
      const cur = portal.listPortals().find((p) => p.id === portalId)!;
      assert.ok(cur.aiBrowserCursor, `cursor must remain defined after ${op} while agentWorking`);
      assert.equal(cur.aiBrowserCursor.x, 320, `cursor.x must be preserved across ${op}`);
      assert.equal(cur.aiBrowserCursor.y, 240, `cursor.y must be preserved across ${op}`);
      assert.ok(
        (cur.aiBrowserLastActionAt ?? 0) > prevActionAt,
        `aiBrowserLastActionAt must advance on ${op}`,
      );
      prevActionAt = cur.aiBrowserLastActionAt ?? 0;
    }

    // Pure background networkCount churn MUST NOT advance aiBrowserLastActionAt
    const sess = [...pool.sessions.values()][0]!;
    await new Promise((r) => setTimeout(r, 380));
    sess.bumpBackgroundNetwork();
    const afterNetOnly = portal.listPortals().find((p) => p.id === portalId)!;
    assert.equal(
      afterNetOnly.aiBrowserLastActionAt,
      prevActionAt,
      "background networkCount churn must NOT bump aiBrowserLastActionAt",
    );

    // Ownership exit via takeover MUST clear cursor immediately
    const tk = await engine.act({ op: "takeover", actor: "user", spaceId });
    assert.equal(tk.ok, true);
    const afterTakeover = portal.listPortals().find((p) => p.id === portalId)!;
    assert.equal(afterTakeover.aiBrowserCursor, undefined, "takeover must clear aiBrowserCursor");
    assert.equal(sess.getCursorOverlay(), null, "takeover must clear CDP session cursor overlay");
  });
});

describe("5. QA P1 fixes: pid:NNN window resolution, macOS SCStream stale-cache SCScreenshotManager fallback & CdpSession persistent cursor", () => {
  test("resolveOpenCuBackgroundWindow parses pid:75858 with priority over loose title matches and preserves windowId across pid/name alternation", async (t) => {
    const { portal } = makePortalFixture(t);
    const capDriver = (
      portal as unknown as {
        capture: {
          listWindows: () => Promise<RemoteWindowInfo[]>;
          captureWindow: () => Promise<{ mime: "image/jpeg"; data: string; width: number; height: number } | null>;
          checkPermissionNote: () => Promise<string | null>;
        };
      }
    ).capture;
    capDriver.listWindows = async () => [
      { id: "screen:0", appName: "macOS 桌面", title: "主屏幕", isScreen: true },
      {
        id: "9002",
        pid: 11111,
        appName: "Terminal",
        bundleId: "com.apple.Terminal",
        title: "Debug log pid:75858",
        bounds: { x: 0, y: 0, width: 1920, height: 1080 },
      },
      {
        id: "9003",
        pid: 75858,
        appName: "海马云电脑",
        bundleId: "com.haima.cloudpc",
        title: "状态栏",
        bounds: { x: 0, y: 0, width: 240, height: 120 },
      },
      {
        id: "9001",
        pid: 75858,
        appName: "海马云电脑",
        bundleId: "com.haima.cloudpc",
        title: "",
        bounds: { x: 40, y: 40, width: 1280, height: 800 },
      },
    ];
    capDriver.captureWindow = async () => ({
      mime: "image/jpeg",
      data: "ZmFrZQ==",
      width: 960,
      height: 556,
    });
    capDriver.checkPermissionNote = async () => null;

    const resolveBg = (
      portal as unknown as {
        resolveOpenCuBackgroundWindowId: (targetApp: string) => Promise<string | undefined>;
      }
    ).resolveOpenCuBackgroundWindowId.bind(portal);

    assert.equal(
      await resolveBg("pid:75858"),
      "9001",
      "pid:75858 must match w.pid === 75858 (largest window) with priority over loose title match",
    );
    assert.equal(await resolveBg("PID:75858"), "9001", "PID:NNN matching must be case-insensitive");
    assert.equal(
      await resolveBg("pid:99999"),
      undefined,
      "unknown pid:NNN must return undefined instead of falling back to loose title/substring match",
    );

    // Verify PortalManager preserves windowId with zero geometryEpoch++ when alternating pid:75858 <-> 海马云电脑
    let hooks!: {
      onSessionChanged: (snap: Record<string, unknown>) => void;
    };
    portal.bindComputerUseEngine({
      setHooks: (h: typeof hooks) => {
        hooks = h;
      },
      dispatchPortalInput: async () => ({ handled: false }),
      captureAndroidFrame: async () => null,
    } as never);
    const now = Date.now();
    hooks.onSessionChanged({
      sessionId: "s-pid",
      portalId: "ptl-cu-s-pid",
      platform: "macos",
      mode: "background",
      ownership: "agentWorking",
      targetApp: "pid:75858",
      createdAt: now,
      updatedAt: now,
      upstreamVersion: "0.9.2",
      upstreamRepoUrl: "https://example.invalid/opencu",
    });
    const cap = await portal.captureFrame("ptl-cu-s-pid");
    assert.ok(cap.frame);
    const item = portal.listPortals().find((p) => p.id === "ptl-cu-s-pid")!;
    assert.equal(item.windowId, "9001");
    const epochBefore = item.geometryEpoch;

    hooks.onSessionChanged({
      sessionId: "s-pid",
      portalId: "ptl-cu-s-pid",
      platform: "macos",
      mode: "background",
      ownership: "agentWorking",
      targetApp: "海马云电脑",
      windowId: undefined,
      createdAt: now,
      updatedAt: Date.now(),
      upstreamVersion: "0.9.2",
      upstreamRepoUrl: "https://example.invalid/opencu",
    });
    const afterAlias = portal.listPortals().find((p) => p.id === "ptl-cu-s-pid")!;
    assert.equal(afterAlias.windowId, "9001");
    assert.equal(afterAlias.geometryEpoch, epochBefore);
  });

  test("OsCaptureDriver forwards freshSinceMs bypassing lastFrameCache, and macOS Swift helper falls back to SCScreenshotManager when SCStream is stale", async (t) => {
    const tmp = mkdtempSync(join(tmpdir(), "hp-oscap-fresh-"));
    t.after(() => rmSync(tmp, { recursive: true, force: true }));
    const fakeBin = join(tmp, "hp-mac-portal-v3");
    writeFileSync(fakeBin, "#!/bin/sh\n");

    const seenArgs: string[][] = [];
    let callNum = 0;
    const driver = new OsCaptureDriver({
      platform: "darwin",
      binDir: tmp,
      hasCmd: () => true,
      execBin: async (_cmd, args) => {
        if (args[0] === "windows") {
          return {
            code: 0,
            stdout: Buffer.from(
              JSON.stringify([{ id: "8812", pid: 75858, appName: "Notes", title: "Notes", bounds: { x: 0, y: 0, width: 960, height: 600 } }]),
            ),
            stderr: "",
          };
        }
        if (args[0] !== "capture") {
          return { code: 0, stdout: Buffer.alloc(0), stderr: "" };
        }
        seenArgs.push([...args]);
        callNum += 1;
        return {
          code: 0,
          stdout: Buffer.from(`fake-jpeg-${callNum}`),
          stderr: `dims:960x600\nbounds:0,0,960,600\ncursor:0.5000,0.5000,1\nseq:${callNum}\n`,
        };
      },
    });
    t.after(() => driver.dispose());

    // 1. Regular capture populates lastFrameCache
    const first = await driver.captureWindow("8812", { maxWidth: 960, quality: 72, fps: 1 });
    assert.ok(first);
    assert.equal(seenArgs.length, 1);

    // 2. Immediate repeat without freshSinceMs hits lastFrameCache (0 extra helper calls)
    const cachedHit = await driver.captureWindow("8812", { maxWidth: 960, quality: 72, fps: 1 });
    assert.ok(cachedHit);
    assert.equal(seenArgs.length, 1, "idle repeat within TTL must reuse lastFrameCache");

    // 3. Immediate post-action refresh WITH freshSinceMs MUST bypass lastFrameCache and forward [sinceSeq="0", String(freshSinceMs)]!
    const actionAt = 1_760_000_123_456;
    const postAction = await driver.captureWindow("8812", {
      maxWidth: 960,
      quality: 72,
      fps: 1,
      freshSinceMs: actionAt,
    });
    assert.ok(postAction);
    assert.equal(seenArgs.length, 2, "freshSinceMs must bypass lastFrameCache and invoke macOS helper");
    assert.equal(seenArgs[1]![0], "capture");
    assert.equal(seenArgs[1]![1], "8812");
    assert.equal(seenArgs[1]![6], "0");
    assert.equal(seenArgs[1]![7], String(actionAt));

    // 4. Verify macOS Swift helper tracks latestFrameAtMs & falls back to SCScreenshotManager when frameAtMs < freshSinceMs
    const osCapSrc = readFileSync(resolve(HOSTD_ROOT, "src/portal/osCapture.ts"), "utf8");
    assert.match(osCapSrc, /var latestFrameAtMs:\s*Int64\s*=\s*0/);
    assert.match(osCapSrc, /let streamFreshForAction = freshSinceMs <= 0 \|\| frameAtMs >= freshSinceMs/);
    assert.match(osCapSrc, /let freshSinceMs = args\.count >= 8 \? \(Int64\(args\[7\]\) \?\? 0\) : 0/);
    assert.match(osCapSrc, /SCScreenshotManager\.captureImage\(contentFilter:\s*filter,\s*configuration:\s*shotCfg\)/);

    // 5. On macOS with swiftc installed, compile MAC_SWIFT_SRC cleanly to prove 0 syntax/type regressions
    if (process.platform === "darwin" && spawnSync("which", ["swiftc"]).status === 0) {
      const m = /const MAC_SWIFT_SRC = `([\s\S]*?)`;\n/.exec(osCapSrc);
      assert.ok(m?.[1], "MAC_SWIFT_SRC literal must be extractable");
      const swiftCode = m[1]
        .replace(/\\`/g, "`")
        .replace(/\\\\/g, "\\")
        .replace(/\\\$/g, "$");
      const swFile = join(tmp, "verify-mac-helper.swift");
      const swBin = join(tmp, "verify-mac-helper");
      writeFileSync(swFile, swiftCode, "utf8");
      const comp = spawnSync("swiftc", ["-O", swFile, "-o", swBin], { encoding: "utf8" });
      assert.equal(comp.status, 0, `swiftc must compile MAC_SWIFT_SRC cleanly: ${comp.stderr}`);
    }
  });

  test("CdpSession keeps cursorVisible=true beyond 5000ms on both screencastFrame and captureScreenshot, clearing only on setCursorOverlay(null)/close", async (t) => {
    const fakeJpegB64 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x01, 0xff, 0xd9]).toString("base64");
    const fakeScreencastB64 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x02, 0xff, 0xd9]).toString("base64");
    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((r) => wss.once("listening", () => r()));
    t.after(async () => {
      for (const client of wss.clients) {
        try {
          client.terminate();
        } catch {
          // ignore
        }
      }
      await new Promise<void>((r) => wss.close(() => r()));
    });
    const addr = wss.address();
    assert.ok(addr && typeof addr !== "string");

    let activeWs: WsSocket | null = null;
    wss.on("connection", (ws) => {
      activeWs = ws;
      ws.on("message", (raw) => {
        const msg = JSON.parse(String(raw)) as { id?: number; method?: string };
        if (typeof msg.id !== "number") return;
        if (msg.method === "Page.captureScreenshot") {
          ws.send(JSON.stringify({ id: msg.id, result: { data: fakeJpegB64 } }));
        } else if (msg.method === "Page.getNavigationHistory") {
          ws.send(
            JSON.stringify({
              id: msg.id,
              result: { currentIndex: 0, entries: [{ id: 1, url: "https://example.com", title: "Example" }] },
            }),
          );
        } else if (msg.method === "Page.getLayoutMetrics") {
          ws.send(
            JSON.stringify({
              id: msg.id,
              result: {
                cssVisualViewport: { pageX: 0, pageY: 0, clientWidth: 1280, clientHeight: 800, scale: 1 },
                visualViewport: { pageX: 0, pageY: 0, clientWidth: 1280, clientHeight: 800, scale: 1 },
              },
            }),
          );
        } else {
          ws.send(JSON.stringify({ id: msg.id, result: {} }));
        }
      });
    });

    const session = new CdpSession("ptl-cdp-cursor", "tgt-cdp-cursor", "https://example.com", undefined, false, {
      width: 1280,
      height: 800,
    });
    t.after(() => session.close());
    await session.connect(`ws://127.0.0.1:${addr.port}`, { skipInitialNavigate: true });

    const emitted: PortalFramePayload[] = [];
    const unsub = session.onFrame((f) => emitted.push(f));
    t.after(unsub);

    // Seed cursor with timestamp 15 seconds in the past (> 5000ms old!)
    const staleCursor: BrowserCursorOverlay = {
      x: 320,
      y: 240,
      viewportW: 1280,
      viewportH: 800,
      op: "click",
      label: "思考中",
      at: Date.now() - 15_000,
    };
    session.setCursorOverlay(staleCursor);

    // 1. Page.captureScreenshot path MUST keep cursorVisible === true past 5000ms
    const snap = await session.captureOnce();
    assert.ok(snap);
    assert.equal(snap.cursorVisible, true, "captureScreenshot must keep cursorVisible=true beyond 5000ms while cursorOverlay is active");

    // 2. Page.screencastFrame path MUST also keep cursorVisible === true past 5000ms
    const beforeLen = emitted.length;
    assert.ok(activeWs);
    (activeWs as WsSocket).send(
      JSON.stringify({
        method: "Page.screencastFrame",
        params: {
          sessionId: 1,
          data: fakeScreencastB64,
          metadata: { deviceWidth: 1280, deviceHeight: 800, timestamp: Date.now() / 1000 },
        },
      }),
    );
    const deadline = Date.now() + 1_000;
    while (emitted.length <= beforeLen && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.ok(emitted.length > beforeLen, "screencastFrame must emit frame to subscriber");
    assert.equal(
      emitted[emitted.length - 1]!.cursorVisible,
      true,
      "screencastFrame must keep cursorVisible=true beyond 5000ms while cursorOverlay is active",
    );

    // 3. Clearing via setCursorOverlay(null) immediately stops emitting cursorVisible
    session.setCursorOverlay(null);
    const snapCleared = await session.captureOnce();
    assert.ok(snapCleared);
    assert.equal(snapCleared.cursorVisible, undefined, "setCursorOverlay(null) must immediately omit cursorVisible");
  });
});
