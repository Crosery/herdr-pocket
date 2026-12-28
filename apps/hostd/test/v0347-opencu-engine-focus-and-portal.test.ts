import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { describe, test, type TestContext } from "node:test";
import type { BrowserCursorOverlay, PortalStreamEvent, RemoteWindowInfo } from "@herdr-pocket/protocol";
import {
  ComputerUseEngine,
  formatOpenCuDiagnosticHint,
  normalizeOpenCuToolInvocation,
} from "../src/computerUseEngine.ts";
import {
  buildActionDoneCursor,
  extractOcrTargetBoxes,
  synthesizeOpenCuPreActionCursor,
} from "../src/openCuCursor.ts";
import { readComputerUseStatus } from "../src/openCuStatus.ts";
import {
  NativeDesktopActionDriver,
  OpenCuActionDriver,
} from "../src/actionChain/desktopDriver.ts";
import { sniffImageDimensions } from "../src/actionChain/openCuDriverHelpers.ts";
import { PortalManager } from "../src/portal/index.ts";
import { MAC_SWIFT_SRC, OsCaptureDriver } from "../src/portal/osCapture.ts";
import { WIN_CS_SRC } from "../src/portal/osCaptureWin.ts";

function makeMinimalJpegBuffer(width: number, height: number): Buffer {
  // Valid SOI + SOF0 marker header carrying width/height + EOI
  const buf = Buffer.alloc(19);
  buf[0] = 0xff; buf[1] = 0xd8; // SOI
  buf[2] = 0xff; buf[3] = 0xc0; // SOF0
  buf.writeUInt16BE(11, 4);     // segment length
  buf[6] = 8;                   // precision
  buf.writeUInt16BE(height, 7);
  buf.writeUInt16BE(width, 9);
  buf[11] = 3;                  // components
  buf[17] = 0xff; buf[18] = 0xd9; // EOI
  return buf;
}

function makePngHeaderBuffer(width: number, height: number): Buffer {
  const buf = Buffer.alloc(32);
  buf.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  buf.writeUInt32BE(13, 8);
  buf.write("IHDR", 12, "ascii");
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

function makeOpenCuMcpFixture(
  t: TestContext,
  handler: (call: { name: string; arguments: Record<string, unknown> }) => unknown,
  opts?: { execBin?: (cmd: string, args: string[]) => Promise<{ code: number; stdout: string; stderr: string }> },
) {
  const calls: Array<{ name: string; arguments: Record<string, unknown> }> = [];
  const engine = new ComputerUseEngine({
    runtimeDeps: { platform: "darwin", arch: "arm64", homeDir: tmpdir(), env: {} },
    enableMacEventSock: false,
    ...(opts?.execBin ? { execBin: opts.execBin } : {}),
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
              serverInfo: { name: "mock-opencu", version: "0.9.5" },
              capabilities: { tools: {} },
            };
          } else if (req.method === "tools/call" && req.params) {
            const call = { name: req.params.name, arguments: req.params.arguments ?? {} };
            calls.push(call);
            result = await handler(call);
          }
          stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result }) + "\n");
        }
      });
      return child as unknown as ChildProcess;
    },
  });
  t.after(() => engine.shutdown());
  return { engine, calls };
}

describe("T-014 Area 1: OpenCU local diagnostics, macOS defaults consent, v0.9.5 state & JPEG dims", () => {
  test("macOS defaults 'Could not find key' resolves windowMoveConsentAlways=false with zero false error note", async (t) => {
    const tmp = mkdtempSync(join(tmpdir(), "hp-opencu-consent-"));
    t.after(() => rmSync(tmp, { recursive: true, force: true }));
    const bin = join(tmp, ".build/OpenCU.app/Contents/MacOS/opencu-engine");
    mkdirSync(dirname(bin), { recursive: true });
    writeFileSync(bin, "mock-bin", { mode: 0o755 });
    writeFileSync(join(tmp, ".engine-version"), "0.9.5");
    const status = await readComputerUseStatus(
      { listSessions: () => [] },
      { enabled: true, forceRefresh: true },
      {
        platform: "darwin",
        arch: "arm64",
        homeDir: tmp,
        installDir: tmp,
        env: { PATH: "" },
        execBin: async (cmd, args) => {
          if (cmd === "/usr/bin/defaults" && args[0] === "read-type") {
            return {
              code: 1,
              stdout: "",
              stderr: "Error: Could not find key 'AlwaysAllowWindowMoves' in domain 'dev.opencu.engine'.\n",
            };
          }
          return { code: 0, stdout: "", stderr: "" };
        },
      },
    );
    assert.equal(status.windowMoveConsentAlways, false);
    assert.equal(status.note?.includes("未能读取窗口移入授权") ?? false, false);
  });

  test("formatOpenCuDiagnosticHint avoids false TCC permission hints on AMBIGUOUS_WINDOW / NO_WINDOW / TIMEOUT", () => {
    const ambiguous = formatOpenCuDiagnosticHint(
      "AMBIGUOUS_WINDOW",
      "The application has several windows but no focused or main Accessibility window.",
      "macos",
    );
    assert.ok(ambiguous && ambiguous.includes("window_id"), `expected window_id hint, got: ${ambiguous}`);
    assert.equal(ambiguous.includes("辅助功能"), false, "AMBIGUOUS_WINDOW must never misreport macOS TCC denial");

    const noWin = formatOpenCuDiagnosticHint("NO_WINDOW", "Finder has no open window", "macos");
    assert.ok(noWin && noWin.includes("可见窗口"));
    assert.equal(noWin.includes("辅助功能"), false);

    const timeout = formatOpenCuDiagnosticHint("TIMEOUT", "MCP tools/call timed out after 135000ms", "macos");
    assert.ok(timeout && timeout.includes("get_app_state") && timeout.includes("超时"));

    const realPerm = formatOpenCuDiagnosticHint("PERMISSION_DENIED", "Accessibility not trusted", "macos");
    assert.ok(realPerm && realPerm.includes("辅助功能"));
  });

  test("ComputerUseEngine parses OpenCU v0.9.5 agent_desktop `state: running|inactive` and protects lastObservedImageDims from cropped region shots", async (t) => {
    const fullJpeg = makeMinimalJpegBuffer(1280, 720).toString("base64");
    const cropJpeg = makeMinimalJpegBuffer(200, 100).toString("base64");
    let desktopState = "running";
    const { engine } = makeOpenCuMcpFixture(t, (call) => {
      if (call.name === "agent_desktop") {
        return {
          content: [{ type: "text", text: JSON.stringify({ state: desktopState, displayID: 42 }) }],
        };
      }
      if (call.name === "get_app_state") {
        const isCrop = Boolean(call.arguments.region);
        return {
          content: [
            { type: "text", text: "App: Notes\nAXButton \"OK\"" },
            { type: "image", data: isCrop ? cropJpeg : fullJpeg, mimeType: "image/jpeg" },
          ],
        };
      }
      return { content: [{ type: "text", text: "ok" }] };
    });

    const st1 = await engine.act({ tool: "agent_desktop", args: { action: "status" } });
    assert.equal(st1.mode, "agent-desktop");
    desktopState = "inactive";
    const st2 = await engine.act({ tool: "agent_desktop", args: { action: "status" } });
    assert.equal(st2.mode, "background");

    const obsFull = await engine.act({ tool: "get_app_state", args: { app: "Notes", includeScreenshot: true } });
    assert.equal(obsFull.ok, true);
    await engine.act({
      tool: "get_app_state",
      args: { app: "Notes", includeScreenshot: true, region: { x: 10, y: 10, width: 200, height: 100 } },
    });
    const clickRes = await engine.act({ tool: "click", args: { app: "Notes", x: 640, y: 360 } });
    assert.equal(clickRes.cursor?.x, 500, "cropped region shot must not corrupt full-window 1280x720 coordinate space");
    assert.equal(clickRes.cursor?.y, 500);
  });

  test("normalizeOpenCuToolInvocation maps drag {x,y,to_x,to_y} to OpenCU v0.9.5 {from_x,from_y,to_x,to_y}", () => {
    const top = normalizeOpenCuToolInvocation("drag", { app: "Notes", x: 100, y: 120, to_x: 400, to_y: 420 }, "macos");
    assert.deepEqual(top.args, { app: "Notes", from_x: 100, from_y: 120, to_x: 400, to_y: 420 });

    const batch = normalizeOpenCuToolInvocation(
      "run_actions",
      { app: "Notes", actions: [{ method: "drag", x: 10, y: 20, to_x: 30, to_y: 40 }] },
      "macos",
    );
    assert.deepEqual(batch.args, {
      app: "Notes",
      actions: [{ method: "drag", from_x: 10, from_y: 20, to_x: 30, to_y: 40 }],
    });
  });
});

describe("T-014 Area 2: Virtual cursor synthesis, run_actions, dblclick, OCR boxes, trails & action_done cleanup", () => {
  const identityNormalize = (inp: {
    x: number;
    y: number;
    fromX?: number;
    fromY?: number;
    refWidth: number;
    refHeight: number;
    box?: { x: number; y: number; width: number; height: number };
    op: string;
    label?: string;
    at?: number;
  }): BrowserCursorOverlay => ({
    x: Math.round((inp.x / inp.refWidth) * 1000),
    y: Math.round((inp.y / inp.refHeight) * 1000),
    ...(inp.fromX !== undefined && inp.fromY !== undefined
      ? { fromX: Math.round((inp.fromX / inp.refWidth) * 1000), fromY: Math.round((inp.fromY / inp.refHeight) * 1000) }
      : {}),
    viewportW: 1000,
    viewportH: 1000,
    ...(inp.box
      ? {
          box: {
            x: Math.round((inp.box.x / inp.refWidth) * 1000),
            y: Math.round((inp.box.y / inp.refHeight) * 1000),
            width: Math.round((inp.box.width / inp.refWidth) * 1000),
            height: Math.round((inp.box.height / inp.refHeight) * 1000),
          },
        }
      : {}),
    op: inp.op,
    label: inp.label ?? inp.op,
    at: inp.at ?? 10_000,
  });

  test("extracts run_actions coords, emits dblclick on click_count>=2, chains prior trails, protects recent click ripple, and matches OCR boxes", () => {
    const ocrBoxes = extractOcrTargetBoxes({
      "opencu/ocr": [{ text: "确认提交", bounds: { x: 800, y: 400, width: 200, height: 100 } }],
    });
    assert.equal(ocrBoxes.length, 1);

    const sess = {
      platform: "macos" as const,
      mode: "background" as const,
      lastObservedImageDims: { width: 1000, height: 1000 },
      ocrBoxes,
      cursor: undefined as BrowserCursorOverlay | undefined,
    };

    // 1) run_actions with double-click extracts coordinates + op=dblclick
    const r1 = synthesizeOpenCuPreActionCursor({
      session: sess,
      tool: "run_actions",
      args: { actions: [{ method: "click", x: 200, y: 300, click_count: 2 }] },
      sanitizeLabel: (t) => t,
      normalizeCursor: identityNormalize,
      synthesizeAndroidElement: () => undefined,
      now: 10_000,
    });
    assert.equal(r1.cursor?.op, "dblclick");
    assert.equal(r1.cursor?.x, 200);
    assert.equal(r1.cursor?.y, 300);
    sess.cursor = r1.cursor;

    // 2) Next single click chains prior cursor as fromX/fromY for smooth trail
    const r2 = synthesizeOpenCuPreActionCursor({
      session: sess,
      tool: "click",
      args: { x: 600, y: 500 },
      sanitizeLabel: (t) => t,
      normalizeCursor: identityNormalize,
      synthesizeAndroidElement: () => undefined,
      now: 10_200,
    });
    assert.equal(r2.cursor?.x, 600);
    assert.equal(r2.cursor?.fromX, 200);
    assert.equal(r2.cursor?.fromY, 300);
    sess.cursor = r2.cursor;

    // 3) Passive get_app_state within <600ms protects recent click ripple & clears stale trail
    const r3 = synthesizeOpenCuPreActionCursor({
      session: sess,
      tool: "get_app_state",
      args: {},
      sanitizeLabel: (t) => t,
      normalizeCursor: identityNormalize,
      synthesizeAndroidElement: () => undefined,
      now: 10_400,
    });
    assert.equal(r3.cursor?.op, "click");
    assert.equal(r3.cursor?.fromX, undefined);

    // 4) Non-coord type_text clears stale fromX/fromY/box
    const r4 = synthesizeOpenCuPreActionCursor({
      session: sess,
      tool: "type_text",
      args: { text: "hello" },
      sanitizeLabel: () => "输入文本",
      normalizeCursor: identityNormalize,
      synthesizeAndroidElement: () => undefined,
      now: 10_900,
    });
    assert.equal(r4.cursor?.op, "type_text");
    assert.equal(r4.cursor?.fromX, undefined);
    assert.equal(r4.cursor?.box, undefined);

    // 5) ocrTarget resolves box center from _meta["opencu/ocr"]
    const r5 = synthesizeOpenCuPreActionCursor({
      session: sess,
      tool: "click",
      args: { ocrTarget: "确认提交" },
      sanitizeLabel: () => "点击控件",
      normalizeCursor: identityNormalize,
      synthesizeAndroidElement: () => undefined,
      now: 11_100,
    });
    assert.equal(r5.cursor?.x, 900);
    assert.equal(r5.cursor?.y, 450);
    assert.ok(r5.cursor?.box);

    // 6) action_done normalizes op to "move" and clears trail/box (no fake 2nd click ripple)
    const done = buildActionDoneCursor(r5.cursor!, "操作完成", 11_300);
    assert.equal(done.op, "move");
    assert.equal(done.fromX, undefined);
    assert.equal(done.box, undefined);

    // 7) agent-desktop projects window-local coords into full displayBounds
    const adSess = {
      platform: "macos" as const,
      mode: "agent-desktop" as const,
      lastObservedImageDims: { width: 500, height: 500 },
      windowBounds: { x: 1000, y: 500, width: 500, height: 500 },
      displayBounds: { x: 0, y: 0, width: 2000, height: 1000 },
    };
    const rAd = synthesizeOpenCuPreActionCursor({
      session: adSess,
      tool: "click",
      args: { x: 250, y: 250 },
      sanitizeLabel: () => "点击控件",
      normalizeCursor: identityNormalize,
      synthesizeAndroidElement: () => undefined,
      now: 12_000,
    });
    // Window center (1000+250, 500+250) = (1250, 750) in 2000x1000 display => (625, 750)
    assert.equal(rAd.cursor?.x, 625);
    assert.equal(rAd.cursor?.y, 750);
  });
});

describe("T-014 Area 3: Non-focus-stealing desktop drivers & OS capture hardening", () => {
  test("OpenCuActionDriver: nonFocusStealing skips activate_app, routes key_hold via OpenCU (0 capture focus steals), preserves #snapshot on fill, sniffs JPEG dims, and hard-blocks AXSecureTextField", async (t) => {
    const jpegB64 = makeMinimalJpegBuffer(1440, 900).toString("base64");
    let secureField = false;
    const { engine, calls } = makeOpenCuMcpFixture(t, (call) => {
      if (call.name === "get_app_state") {
        return {
          content: [
            { type: "text", text: "App: Notes\nAXTextArea" },
            ...(call.arguments.includeScreenshot ? [{ type: "image", data: jpegB64, mimeType: "image/jpeg" }] : []),
          ],
          _meta: secureField ? { "opencu/secureInput": true, "opencu/focusedRole": "AXSecureTextField" } : {},
        };
      }
      return { content: [{ type: "text", text: "ok" }] };
    });

    const captureInjects: unknown[] = [];
    const fakeCapture = {
      listWindows: async (): Promise<RemoteWindowInfo[]> => [
        { id: "999", pid: 999, appName: "UserTypingEditor", title: "Draft.md", bounds: { x: 0, y: 0, width: 1200, height: 800 } },
        { id: "701", pid: 701, appName: "Notes", title: "Notes", bounds: { x: 100, y: 80, width: 900, height: 600 } },
      ],
      injectInput: async (...args: unknown[]) => {
        captureInjects.push(args);
      },
      captureWindow: async () => null,
    } as unknown as OsCaptureDriver;

    const driver = new OpenCuActionDriver({
      cuEngine: engine,
      capture: fakeCapture,
      appName: "Notes",
      nonFocusStealing: true,
    });

    const obs = await driver.observe();
    assert.equal(obs.geometry.imageWidth, 1440, "JPEG screenshot dims must be sniffed accurately");
    assert.equal(obs.geometry.imageHeight, 900);
    assert.deepEqual(obs.bounds, { x: 100, y: 80, width: 900, height: 600 }, "window bounds enriched from capture.listWindows");

    // 1) Typing while UserTypingEditor is frontmost must NOT call activate_app when nonFocusStealing=true
    const callsBeforeType = calls.length;
    const fillRes = await driver.executeBatch(
      [{ kind: "fill", point: { x: 200, y: 200 }, text: "bg-safe" }],
      { requireFocusMatch: true, expectedFocus: { pid: 701, appName: "Notes", windowId: "701" } },
    );
    assert.equal(fillRes.ok, true);
    const fillSubCalls = calls.slice(callsBeforeType);
    assert.equal(fillSubCalls.some((c) => c.name === "activate_app"), false, "nonFocusStealing must never steal focus via activate_app");
    const preCheckStateCall = fillSubCalls.find((c) => c.name === "get_app_state");
    assert.equal(preCheckStateCall?.arguments.includeScreenshot, true, "point-bearing fill must keep includeScreenshot:true to preserve OpenCU #snapshot");

    // 2) key_hold & restoreCursor must NOT call capture.injectInput on macOS background
    const holdRes = await driver.executeBatch([{ kind: "key_hold", keys: ["a"], holdMs: 30 }]);
    assert.equal(holdRes.ok, true);
    await driver.restoreCursor({ x: 150, y: 150 });
    assert.equal(captureInjects.length, 0, "OpenCuActionDriver must never bypass OpenCU into capture.injectInput on macOS background");

    // 3) AXSecureTextField MUST still hard-block unconditionally!
    secureField = true;
    const secRes = await driver.executeBatch([{ kind: "opencu_type", text: "secret-never" }]);
    assert.equal(secRes.ok, false);
    assert.equal(secRes.secureInputBlocked, true);

    await driver.close();
  });

  test("NativeDesktopActionDriver.getFocusState reports true Z-order frontmost window instead of background target", async () => {
    const fakeCapture = {
      listWindows: async (): Promise<RemoteWindowInfo[]> => [
        { id: "screen:0", appName: "macOS 桌面", title: "主屏幕", isScreen: true, bounds: { x: 0, y: 0, width: 1440, height: 900 } },
        { id: "101", pid: 101, appName: "UserBrowser", title: "Active Tab", bounds: { x: 0, y: 0, width: 1200, height: 800 } },
        { id: "202", pid: 202, appName: "TargetApp", title: "Background", bounds: { x: 40, y: 40, width: 800, height: 600 } },
      ],
    } as unknown as OsCaptureDriver;
    const drv = new NativeDesktopActionDriver({ capture: fakeCapture, appName: "TargetApp", windowId: "202" });
    const focus = await drv.getFocusState();
    drv.dispose();
    assert.equal(focus.frontmostPid, 101);
    assert.equal(focus.frontmostApp, "UserBrowser");
    assert.equal(focus.focusedWindowId, "101");
  });

  test("osCapture preserves real screen:0 bounds, forwards allowWarp/noActivate, chunks >20 UTF-16 chars, and uses PER_MONITOR_AWARE_V2 on Windows", async (t) => {
    assert.match(MAC_SWIFT_SRC, /postUnicodeText/);
    assert.match(MAC_SWIFT_SRC, /let maxChunk = 20/);
    assert.match(MAC_SWIFT_SRC, /0xD800 && lastUnit <= 0xDBFF/);
    assert.match(MAC_SWIFT_SRC, /ev\.postToPid\(pid\)/);
    assert.match(MAC_SWIFT_SRC, /let allowWarp = args\.count >= 8 && args\[7\] == "1"/);
    assert.match(WIN_CS_SRC, /SetProcessDpiAwarenessContext\(new IntPtr\(-4\)\)/);

    const binDir = mkdtempSync(join(tmpdir(), "hp-oscap-bin-"));
    t.after(() => rmSync(binDir, { recursive: true, force: true }));
    writeFileSync(join(binDir, "hp-mac-portal-v3"), "mock-bin");
    writeFileSync(join(binDir, "hp-mac-portal-v3.swift"), MAC_SWIFT_SRC);

    const execArgs: string[][] = [];
    const driver = new OsCaptureDriver({
      platform: "darwin",
      binDir,
      portalBridgeSocket: join(binDir, "nonexistent-bridge.sock"),
      hasCmd: (c) => c === "swiftc",
      execBin: async (_cmd, args) => {
        execArgs.push(args);
        if (args[0] === "list") {
          return {
            code: 0,
            stderr: "",
            stdout: Buffer.from(
              JSON.stringify([
                { id: "screen:0", appName: "macOS 桌面", title: "主屏幕 (2560x1440)", isScreen: true, bounds: { x: 0, y: 0, width: 2560, height: 1440 } },
                { id: "501", appName: "Notes", title: "Notes", pid: 501, bounds: { x: 10, y: 20, width: 800, height: 600 } },
              ]),
            ),
          };
        }
        return { code: 0, stderr: "", stdout: Buffer.alloc(0) };
      },
    });
    const wins = await driver.listWindows();
    const screens = wins.filter((w) => w.id === "screen:0");
    assert.equal(screens.length, 1, "must not prepend duplicate bounds-less screen:0");
    assert.deepEqual(screens[0]!.bounds, { x: 0, y: 0, width: 2560, height: 1440 });

    await driver.injectInput("501", { type: "pointer", action: "move", nx: 0.5, ny: 0.5 }, { allowWarp: true, noActivate: true });
    const clickCall = execArgs.find((a) => a[0] === "click");
    assert.ok(clickCall, "expected click helper invocation");
    assert.equal(clickCall[7], "1", "allowWarp must be forwarded as arg 7");
    assert.equal(clickCall[8], "1", "noActivate must be forwarded as arg 8");

    const sniffed = sniffImageDimensions(makeMinimalJpegBuffer(1920, 1080));
    assert.deepEqual(sniffed, { width: 1920, height: 1080 });
    driver.dispose();
  });
});

describe("T-014 Area 4: PortalManager <-> ComputerUseEngine takeover sync, 1x JPEG geometry, remote allowWarp & Android drag coalescing", () => {
  test("PortalManager syncs resolved windowId+bounds to ComputerUseEngine so macOS background takeover succeeds without _meta['opencu/window'], and preserves 1x JPEG vs 2x PNG geometry", async (t) => {
    const tmp = mkdtempSync(join(tmpdir(), "hp-opencu-takeover-"));
    const events: PortalStreamEvent[] = [];
    const { engine } = makeOpenCuMcpFixture(t, (call) => {
      if (call.name === "get_app_state") {
        return {
          content: [
            { type: "text", text: "App: Notes\nAXButton \"Save\"" },
            { type: "image", data: makeMinimalJpegBuffer(1280, 720).toString("base64"), mimeType: "image/jpeg" },
          ],
        };
      }
      return { content: [{ type: "text", text: "ok" }] };
    });

    const portal = new PortalManager({
      hostId: () => "host-mac",
      getAgents: () => [],
      getTerminals: () => new Map(),
      getFilesOptions: () => ({}),
      getDirectInfo: () => ({ port: null, addrs: [], connectedCount: 0 }),
      hasRemoteViewers: () => true,
      onPortalEvent: (ev) => events.push(ev),
      stateDir: tmp,
    });
    t.after(() => {
      portal.stop();
      rmSync(tmp, { recursive: true, force: true });
    });

    const injected: Array<{ win: string; action: string; opts?: { allowWarp?: boolean } }> = [];
    const cap = (portal as unknown as {
      capture: {
        listWindows: () => Promise<RemoteWindowInfo[]>;
        captureWindow: () => Promise<{ mime: "image/jpeg"; data: string; width: number; height: number; bounds?: RemoteWindowInfo["bounds"] } | null>;
        injectInput: (win: string, input: { type: string; action?: string }, opts?: { allowWarp?: boolean }) => Promise<void>;
        checkPermissionNote: () => Promise<string | null>;
      };
    }).capture;
    cap.listWindows = async () => [
      { id: "7788", appName: "Notes", title: "Notes", pid: 7788, bounds: { x: 20, y: 30, width: 1280, height: 720 } },
    ];
    cap.captureWindow = async () => ({
      mime: "image/jpeg",
      data: makeMinimalJpegBuffer(1280, 720).toString("base64"),
      width: 1280,
      height: 720,
      bounds: { x: 20, y: 30, width: 1280, height: 720 },
    });
    cap.injectInput = async (win, input, opts) => {
      injected.push({ win, action: input.action ?? input.type, opts });
    };
    cap.checkPermissionNote = async () => null;

    portal.bindComputerUseEngine(engine);

    const obs = await engine.act({ tool: "get_app_state", args: { app: "Notes", includeScreenshot: true } });
    const portalId = obs.portalId!;
    assert.ok(portalId);
    const portalItem = portal.listPortals().find((p) => p.id === portalId)!;
    // OpenCU v0.9.5 1x JPEG frame must NOT be blindly halved to 640x360
    assert.equal(portalItem.logicalWidth, 1280);
    assert.equal(portalItem.logicalHeight, 720);
    assert.equal(portalItem.displayScale, 1);

    // Expire cached CU frame so captureFrame resolves target window via osCapture & syncs back to engine
    const cuFrames = (portal as unknown as { cuLastFrames: Map<string, { at: number }> }).cuLastFrames;
    cuFrames.get(portalId)!.at = Date.now() - 10_000;
    await portal.captureFrame(portalId);
    assert.equal(portal.listPortals().find((p) => p.id === portalId)?.windowId, "7788");

    // Takeover and send remote Mobile pointer move + click -> must route to window "7788" with allowWarp=true!
    await engine.takeover({ sessionId: obs.sessionId, actor: "user" });
    await portal.sendInput(portalId, { type: "pointer", action: "move", nx: 0.5, ny: 0.5 });
    await portal.sendInput(portalId, { type: "pointer", action: "click", nx: 0.5, ny: 0.5, button: "left" });
    assert.deepEqual(
      injected.map((i) => [i.win, i.action, i.opts?.allowWarp]),
      [
        ["7788", "move", true],
        ["7788", "click", true],
      ],
    );

    // Meanwhile a Retina 2x PNG frame on a separate session still yields 864x502 @ 2x
    const pngItem = (portal as unknown as {
      applyCanonicalFrameGeometry: (
        item: { id: string; computerUse?: { platform: string } },
        w: number,
        h: number,
        src: "opencu" | "os_capture",
        b?: null,
        mime?: string,
      ) => { logicalWidth: number; logicalHeight: number; displayScale: number };
    }).applyCanonicalFrameGeometry({ id: "ptl-png-check", computerUse: { platform: "macos" } }, 1728, 1003, "opencu", null, "image/png");
    assert.equal(pngItem.logicalWidth, 864);
    assert.equal(pngItem.logicalHeight, 502);
    assert.equal(pngItem.displayScale, 2);
  });

  test("Android OpenCU coalesces live down->drag->drag->up into one smooth adb swipe while keeping explicit fromNx/fromNy swipe immediate", async (t) => {
    const adbCalls: string[][] = [];
    const { engine } = makeOpenCuMcpFixture(
      t,
      () => ({ content: [{ type: "text", text: "ok" }] }),
      {
        execBin: async (_cmd, args) => {
          adbCalls.push(args);
          if (args.includes("wm")) return { code: 0, stdout: "Physical size: 1080x2400\n", stderr: "" };
          return { code: 0, stdout: "", stderr: "" };
        },
      },
    );

    const sess = {
      sessionId: "cu-and-1",
      sessionKey: "default|android:SER123",
      portalId: "ptl-cu-cu-and-1",
      target: "android:SER123",
      platform: "android" as const,
      mode: "foreground" as const,
      ownership: "user" as const,
      androidSerial: "SER123",
      androidScreen: { width: 1080, height: 2400 },
      androidElements: new Map(),
      boundAppAliases: new Set<string>(),
      pendingCalls: new Map(),
      queue: Promise.resolve(),
      notificationListeners: new Set(),
      nextRpcId: 1,
      needsObservation: false,
      stoppedPermanent: false,
      closing: false,
      child: null,
      stdoutRl: null,
      mcpInitialized: false,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      lastActivityAt: Date.now(),
    };
    const internals = engine as unknown as { sessions: Map<string, unknown>; sessionsById: Map<string, unknown> };
    internals.sessions.set(sess.sessionKey, sess);
    internals.sessionsById.set(sess.sessionId, sess);

    await engine.dispatchPortalInput(sess.sessionId, { type: "pointer", action: "down", nx: 0.2, ny: 0.2 });
    await engine.dispatchPortalInput(sess.sessionId, { type: "pointer", action: "drag", nx: 0.4, ny: 0.4 });
    await engine.dispatchPortalInput(sess.sessionId, { type: "pointer", action: "drag", nx: 0.6, ny: 0.6 });
    assert.equal(adbCalls.filter((a) => a.includes("swipe")).length, 0, "incremental drag ticks must coalesce until pointer up");
    await engine.dispatchPortalInput(sess.sessionId, { type: "pointer", action: "up", nx: 0.8, ny: 0.8 });
    const swipesAfterUp = adbCalls.filter((a) => a.includes("swipe"));
    assert.equal(swipesAfterUp.length, 1, "pointer up must emit exactly one continuous adb swipe");
    const swipeIdx = swipesAfterUp[0]!.indexOf("swipe");
    assert.deepEqual(swipesAfterUp[0]!.slice(swipeIdx + 1, swipeIdx + 5), ["216", "480", "864", "1920"]);

    // Explicit fromNx/fromNy single-shot drag fires immediately
    await engine.dispatchPortalInput(
      sess.sessionId,
      { type: "pointer", action: "drag", fromNx: 0.1, fromNy: 0.1, nx: 0.5, ny: 0.5 } as never,
    );
    assert.equal(adbCalls.filter((a) => a.includes("swipe")).length, 2);
  });
});
