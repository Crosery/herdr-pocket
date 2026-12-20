/**
 * Permanent Regression & Real-Chrome Dual-Layer Game Benchmark Suite:
 * 1. Additive Action-Chain protocol validation (`key_down`, `key_up`, `key_hold`, `drag`, `tacticalPlanner`)
 * 2. Production `OpenCuActionDriver` + real `ComputerUseEngine` (hermetic MCP JSON-RPC 2.0 stdio):
 *    - Real window screenshot capture (PNG) + active post-click frame pull (`主动催帧`)
 *    - Multi-display Retina 2x & negative-origin coordinate space mapping (<0.5pt error)
 *    - Atomic `run_actions` batching, `fill` select-all+BackSpace clear, real `key_hold` duration,
 *      explicit error on unsupported actions, CJK `paste(format:"text")`
 *    - Security invariant parity: D04 Focus Drift Guard, D07 Destructive Gate, D11 Mouse Wins
 *      `recordAgentPointer` + `restoreCursor` + `releaseAllModifiers`, QA-R1-1 unconditional
 *      `SecureEventInput` / `AXSecureTextField` hard pause
 *    - Emergency-stop isolation stress test (12 rounds aborting action chains NEVER poisons user OpenCU sessions!)
 * 3. `extractJsonObject` balanced-brace edge cases, `LiveLlmTacticalPlanner` strict anti-wash & HTTP proxy support
 * 4. Mahjong exact shanten, agari, tenpai waits, and ukeire tile-efficiency invariants
 * 5. Real Headless Chrome (`BrowserActionDriver`):
 *    - P1-1 zero ephemeral space leak, P1-2 unsupported kind rejection + post-navigate auth-gate block,
 *      P1-4 `captureFrame` explicit error propagation + Retina `dpr: 2` `contentScale`
 *    - Game A (Mario): 1A CDP variable-height gravity, W/A/D/Space combo hold, burst throughput,
 *      mid-hold `AbortSignal` emergency stop; 1B Zero-Memory-Backdoor pure pixel-vision 3/3 level clear
 *    - Game B (Mahjong): Zero-Memory-Backdoor pure DOM observation 5-hand strategy (100% legal compliance)
 *    - Production `runHostActionChain(..., tacticalPlanner: { enabled: true })` + real HTTP `DecisionBackend`
 */
import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { PassThrough } from "node:stream";
import { describe, test } from "node:test";
import {
  ACTION_CHAIN_MAX_CHORD_KEYS,
  ACTION_CHAIN_MAX_HOLD_MS,
  ActionChainValidationError,
  validateAndNormalizeActionChainParams,
} from "@herdr-pocket/protocol";
import { AiBrowserEngine } from "../src/aiBrowserEngine.ts";
import { ComputerUseEngine } from "../src/computerUseEngine.ts";
import { encodeRgbaToPng } from "../src/visualGrounding.ts";
import {
  BrowserActionDriver,
  computeTrimmedMad,
  executeTacticalGoalWithActionChain,
  extractJsonObject,
  HumanTakeoverGuard,
  LiveLlmTacticalPlanner,
  OpenCuActionDriver,
  resolveLiveLlmPlannerConfigFromEnv,
  runHostActionChain,
  type DecisionResponse,
  type DesktopFocusState,
  type ShortHorizonPlanner,
} from "../src/actionChain/index.ts";
import {
  calculateMahjongShanten,
  evaluateMahjongDiscards,
  findMahjongWaits,
  MAHJONG_BENCH_SEEDS,
  MahjongDomTacticalPlanner,
  MARIO_LEVEL_COUNT,
  MarioPixelVisionPlanner,
  parseMahjongStateFromDomObservation,
  perceiveMarioFromJpegBuffer,
  startRealGameArenaServer,
  tilesToCounts,
  type MahjongGameState,
  type MarioGameState,
} from "./helpers/realGameArenas.ts";

const FAST_SETTLE = { onsetCapMs: 25, quiescenceCapMs: 45, pollIntervalMs: 8 };
const UNIT_SETTLE = { onsetCapMs: 5, quiescenceCapMs: 10, pollIntervalMs: 1 };
const GAME_SAFETY_POLICY = { requireWindowFocusMatch: false, mouseWinsAbort: false };
const MARIO_MAX_CYCLES = 90;
const MAHJONG_MAX_TURNS = 64;
const ABORT_HOLD_MS = 1_200;
const ABORT_DELAY_MS = 90;
const ABORT_LATENCY_CAP_MS = 250;
const OPENCU_ABORT_STRESS_ROUNDS = 12;
const OPENCU_IMG_W = 640;
const OPENCU_IMG_H = 360;

function makeSolidPngBase64(width: number, height: number, rgb: [number, number, number]): string {
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i += 1) {
    rgba[i * 4] = rgb[0];
    rgba[i * 4 + 1] = rgb[1];
    rgba[i * 4 + 2] = rgb[2];
    rgba[i * 4 + 3] = 255;
  }
  return encodeRgbaToPng(rgba, width, height).toString("base64");
}

function makeSimpleDecision(actionId: string, targetRef: string, done = false): DecisionResponse {
  return {
    doneNoul: done ? 0.98 : 0.03,
    doneConfidence: 0.96,
    riskGate: 0.01,
    action: {
      choice: actionId,
      top1Prob: 0.96,
      top2Prob: 0.02,
      margin: 0.94,
      confidence: 0.96,
      noneProbability: 0.01,
      probabilities: { [actionId]: 0.96, _other: 0.02 },
    },
    target: {
      choice: targetRef,
      top1Prob: 0.95,
      top2Prob: 0.02,
      margin: 0.93,
      confidence: 0.95,
      noneProbability: 0.01,
      probabilities: { [targetRef]: 0.95, _other: 0.02, none: 0.01 },
    },
    apiMs: 0.1,
    model: "test-deterministic",
  };
}

function createFakeOpenCuMcpServer(opts?: {
  windowRect?: { x: number; y: number; width: number; height: number };
  contentRectPx?: { x: number; y: number; width: number; height: number };
  elementsCoordSpace?: "global_logical" | "window_logical" | "image_px";
  includeDestructiveButton?: boolean;
}) {
  const winRect = opts?.windowRect ?? { x: -1920, y: -120, width: 1280, height: 720 };
  const calls: Array<{ name: string; arguments: Record<string, unknown> }> = [];
  let bgColor: [number, number, number] = [24, 48, 86];
  let mutationCount = 0;
  let activateSucceeds = true;
  let onActivateApp: ((app: string) => void) | undefined;
  let secureFieldFocused = false;

  const engine = new ComputerUseEngine({
    runtimeDeps: { platform: "darwin", homeDir: tmpdir(), env: {} },
    enableMacEventSock: false,
    allowShortTimeoutForTest: true,
    defaultCallTimeoutMs: 10_000,
    spawnOpenCu() {
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const child = Object.assign(new EventEmitter(), {
        stdin,
        stdout,
        stderr: new PassThrough(),
        kill() {
          stdout.end();
          child.emit("exit", 0);
          return true;
        },
      });
      let buf = "";
      stdin.on("data", (chunk: Buffer) => {
        buf += chunk.toString("utf8");
        const lines = buf.split("\n");
        buf = lines.pop() ?? "";
        for (const raw of lines) {
          if (!raw.trim()) continue;
          const req = JSON.parse(raw) as { id?: number; method?: string; params?: { name: string; arguments: Record<string, unknown> } };
          if (req.id === undefined) continue;
          const send = (result: Record<string, unknown>) => {
            if (!stdout.writableEnded) {
              stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result }) + "\n");
            }
          };
          if (req.method !== "tools/call" || !req.params) {
            send({});
            continue;
          }
          const call = req.params;
          calls.push(call);
          if (call.name === "activate_app") {
            if (!activateSucceeds) {
              send({ isError: true, content: [{ type: "text", text: "activate_app failed" }] });
              continue;
            }
            onActivateApp?.(String(call.arguments.app ?? ""));
            send({ content: [{ type: "text", text: `activated ${String(call.arguments.app ?? "")}` }] });
            continue;
          }
          if (call.name === "get_app_state") {
            const img = call.arguments.includeScreenshot
              ? makeSolidPngBase64(OPENCU_IMG_W, OPENCU_IMG_H, bgColor)
              : undefined;
            const elements: Array<Record<string, unknown>> = [
              {
                id: "btn_cancel",
                role: "AXButton",
                label: "Cancel",
                bounds:
                  opts?.elementsCoordSpace === "image_px"
                    ? { x: 40, y: 90, width: 90, height: 36 }
                    : { x: winRect.x + 120, y: winRect.y + 180, width: 90, height: 36 },
                enabled: true,
                actions: ["AXPress"],
              },
              {
                id: "btn_commit",
                role: "AXButton",
                label: "Apply Changes",
                bounds:
                  opts?.elementsCoordSpace === "image_px"
                    ? { x: 160, y: 90, width: 120, height: 36 }
                    : { x: winRect.x + 320, y: winRect.y + 180, width: 140, height: 36 },
                enabled: true,
                actions: ["AXPress"],
              },
            ];
            if (opts?.includeDestructiveButton) {
              elements.push({
                id: "btn_delete_prod",
                role: "AXButton",
                label: "永久删除生产数据库",
                isDestructive: true,
                bounds:
                  opts?.elementsCoordSpace === "image_px"
                    ? { x: 340, y: 90, width: 160, height: 36 }
                    : { x: winRect.x + 500, y: winRect.y + 180, width: 160, height: 36 },
                enabled: true,
                actions: ["AXPress"],
              });
            }
            send({
              content: [
                { type: "text", text: `App: DeckApp\nWindow: "Workbench"\nMutations: ${mutationCount}` },
                ...(img ? [{ type: "image", data: img, mimeType: "image/png" }] : []),
              ],
              _meta: {
                "opencu/app": { name: "DeckApp", pid: 7742 },
                "opencu/window": { id: 9102, title: "Workbench", ...winRect },
                "opencu/screenshot": {
                  width: OPENCU_IMG_W,
                  height: OPENCU_IMG_H,
                  scale: 2,
                  ...(opts?.contentRectPx ? { contentRectPx: opts.contentRectPx } : {}),
                },
                ...(opts?.elementsCoordSpace ? { "opencu/elementsCoordSpace": opts.elementsCoordSpace } : {}),
                ...(secureFieldFocused
                  ? {
                      "opencu/focusedRole": "AXSecureTextField",
                      "opencu/focusedElementSig": "AXSecureTextField:pw_input",
                      "opencu/secureInput": true,
                    }
                  : {}),
                "opencu/elements": elements,
              },
            });
            continue;
          }
          if (call.name === "click" || call.name === "run_actions" || call.name === "drag" || call.name === "scroll" || call.name === "press_key") {
            mutationCount += 1;
            bgColor = [232, 88, 62];
            // Omit inline screenshot to verify OpenCuActionDriver actively pulls a fresh frame!
            send({ content: [{ type: "text", text: `${call.name} completed (#${mutationCount})` }] });
            continue;
          }
          send({ content: [{ type: "text", text: `${call.name} ok` }] });
        }
      });
      stdin.on("finish", () => {
        stdout.end();
        child.emit("exit", 0);
      });
      return child as unknown as ChildProcess;
    },
  });

  return {
    engine,
    calls,
    setActivateSucceeds(v: boolean) {
      activateSucceeds = v;
    },
    setOnActivateApp(fn: ((app: string) => void) | undefined) {
      onActivateApp = fn;
    },
    setSecureFieldFocused(v: boolean) {
      secureFieldFocused = v;
    },
  };
}

describe("Wave 2: Real Action-Chain Dual Drivers & Zero-Backdoor Playable HTML5 Game Benchmarks", () => {
  test("1. Protocol schema accepts additive browser/game/OpenCU/tacticalPlanner fields & rejects invalid bounds", () => {
    const normalized = validateAndNormalizeActionChainParams({
      goal: "Execute combo jump and drag",
      target: { mode: "browser", url: "http://127.0.0.1:8080/mario" },
      tacticalPlanner: {
        enabled: true,
        baseUrl: "http://127.0.0.1:9000",
        model: "tactical-v1",
        apiKeyEnv: "ACTION_CHAIN_LLM_API_KEY",
        timeoutMs: 4_000,
        fallbackOnError: true,
      },
      actions: [
        {
          id: "combo_jump",
          kind: "batch",
          label: "Hold D+Space",
          targetMode: "none",
          microBatch: [
            { kind: "key_down", key: "d" },
            { kind: "key_hold", keys: ["Space"], holdMs: 360 },
            { kind: "wait", waitMs: 220 },
            { kind: "key_up", key: "d" },
          ],
        },
        {
          id: "pan_canvas",
          kind: "drag",
          label: "Right-button drag",
          targetMode: "point",
          point: { x: 200, y: 200 },
          dragDelta: { dx: 120, dy: -40 },
          dragSteps: 12,
          dragDurationMs: 140,
          button: "right",
        },
      ],
    });
    assert.equal(normalized.target.mode, "browser");
    assert.equal(normalized.target.url, "http://127.0.0.1:8080/mario");
    assert.equal(normalized.tacticalPlanner?.enabled, true);
    assert.equal(normalized.actions[0]?.microBatch?.length, 4);
    assert.equal(normalized.actions[1]?.button, "right");

    assert.throws(
      () =>
        validateAndNormalizeActionChainParams({
          goal: "bad chord",
          actions: [
            {
              id: "too_many",
              kind: "key_hold",
              label: "Too many keys",
              keys: Array.from({ length: ACTION_CHAIN_MAX_CHORD_KEYS + 1 }, (_, i) => `k${i}`),
              holdMs: 100,
            },
          ],
        }),
      ActionChainValidationError,
    );

    assert.throws(
      () =>
        validateAndNormalizeActionChainParams({
          goal: "bad hold",
          actions: [{ id: "over_hold", kind: "key_hold", label: "Over hold", key: "d", holdMs: ACTION_CHAIN_MAX_HOLD_MS + 1 }],
        }),
      ActionChainValidationError,
    );

    assert.throws(
      () =>
        validateAndNormalizeActionChainParams({
          goal: "bad url",
          target: { mode: "browser", url: "https://user:pass@pocket.example.com/app" },
        }),
      ActionChainValidationError,
    );

    assert.throws(
      () =>
        validateAndNormalizeActionChainParams({
          goal: "bad planner secret",
          tacticalPlanner: { enabled: true, apiKeyEnv: "sk-raw-secret-must-fail" },
        }),
      ActionChainValidationError,
    );
  });

  test("2. OpenCuActionDriver + real ComputerUseEngine: post-click active frame pull, multi-display coords, P0-1 security parity (D04/D07/D11/QA-R1-1), P1-3 key_hold/fill/reject & abort isolation stress", async (t) => {
    const harness = createFakeOpenCuMcpServer({
      windowRect: { x: -1920, y: -120, width: 1280, height: 720 },
      contentRectPx: { x: 20, y: 10, width: 600, height: 340 },
      elementsCoordSpace: "image_px",
      includeDestructiveButton: true,
    });
    const { engine, calls } = harness;
    t.after(() => engine.shutdown());

    // Pre-existing user/assistant OpenCU session must stay completely isolated & unpoisoned
    const userBefore = await engine.act({
      agentKey: "__assistant__",
      tool: "get_app_state",
      args: { app: "DeckApp", includeScreenshot: true },
    });
    assert.equal(userBefore.ok, true);
    assert.equal(userBefore.ownership, "agentWorking");

    const driver = new OpenCuActionDriver({
      cuEngine: engine,
      appName: "DeckApp",
      coordSpace: "global_logical",
    });

    const obs = await driver.observe();
    assert.ok(obs.latestFrame, "observe() must populate LatestFrameSlot from OpenCU PNG screenshot");
    assert.equal(obs.axRoots.length, 3);
    const frameBefore = obs.latestFrame;
    const seqBefore = driver.frameSlot.sequence;

    // Multi-display Retina + contentRectPx inverse mapping (<0.5pt error)
    const testLogical = driver.mapImagePixelToLogical(320, 180);
    assert.ok(Math.abs(testLogical.x - (-1920 + 640)) < 0.5, `unexpected x=${testLogical.x}`);
    assert.ok(Math.abs(testLogical.y - (-120 + 360)) < 0.5, `unexpected y=${testLogical.y}`);

    const imgDriver = new OpenCuActionDriver({
      cuEngine: engine,
      appName: "DeckApp",
      coordSpace: "image_px",
    });
    await imgDriver.observe();
    const mappedBackPx = imgDriver.mapLogicalPointToOpenCuCoords(testLogical);
    assert.ok(Math.abs(mappedBackPx.x - 320) < 0.5 && Math.abs(mappedBackPx.y - 180) < 0.5);
    await imgDriver.close();

    // P1-3(a): Unsupported action kind MUST fail explicitly (never silently skipped!)
    const badKindRes = await driver.executeBatch([{ kind: "navigate", url: "https://pocket.example.com" }]);
    assert.equal(badKindRes.ok, false);
    assert.equal(badKindRes.stepsExecuted, 0);
    assert.match(badKindRes.error ?? "", /does not support action kind/i);

    // P1-3(b): `fill` MUST select-all + BackSpace before writing, and CJK uses `paste(format:"text")`
    const callsBeforeFill = calls.length;
    const fillRes = await driver.executeBatch([
      { kind: "fill", point: { x: -1600, y: 198 }, text: "覆盖旧内容" },
    ]);
    assert.equal(fillRes.ok, true);
    const fillRunActions = calls.slice(callsBeforeFill).find((c) => c.name === "run_actions");
    assert.ok(fillRunActions, "fill with point must batch click + select-all + BackSpace + paste into run_actions");
    const fillActs = fillRunActions.arguments.actions as Array<Record<string, unknown>>;
    const selAllIdx = fillActs.findIndex((a) => a.method === "press_key" && /^(?:super|ctrl)\+a$/i.test(String(a.key)));
    const bsIdx = fillActs.findIndex((a) => a.method === "press_key" && a.key === "BackSpace");
    const pasteIdx = fillActs.findIndex((a) => a.method === "paste" && a.format === "text" && a.text === "覆盖旧内容");
    assert.ok(selAllIdx >= 0 && bsIdx > selAllIdx && pasteIdx > bsIdx, `unexpected fill order: ${JSON.stringify(fillActs)}`);

    // P1-3(c): `key_hold` MUST honor `holdMs` duration (not collapse to 0ms instant tap)
    const tHold0 = performance.now();
    const holdRes = await driver.executeBatch([{ kind: "key_hold", keys: ["d", "Space"], holdMs: 140 }]);
    const holdElapsed = performance.now() - tHold0;
    assert.equal(holdRes.ok, true);
    assert.ok(holdElapsed >= 115, `OpenCuActionDriver key_hold must hold for ~140ms, got ${holdElapsed.toFixed(1)}ms`);
    assert.equal(driver.heldModifierCount, 0, "modifiers must be released after key_hold");
    const holdCall = [...calls].reverse().find((c) => c.name === "press_key");
    assert.equal(holdCall?.arguments.hold_ms, 140);

    // Post-click active frame pull (`主动催帧`)
    assert.ok(driver.postActionFramePulls >= 1);
    assert.ok(driver.frameSlot.sequence > seqBefore, "frameSlot sequence must advance after post-click frame pull");
    const frameAfter = driver.frameSlot.peek()!;
    assert.ok(computeTrimmedMad(frameBefore.thumb64x40, frameAfter.thumb64x40) > 0.05);
    await driver.close();

    // P0-1 (D04 Focus Drift Guard): foreign foreground PID blocks typing with 0 leaked chars, then recovers when reactivated!
    let liveFocus: Partial<DesktopFocusState> = {
      frontmostPid: 7742,
      frontmostApp: "DeckApp",
      focusedWindowId: "9102",
      focusedWindowTitle: "Workbench",
      secureEventInputEnabled: false,
    };
    const guardedDriver = new OpenCuActionDriver({
      cuEngine: engine,
      appName: "DeckApp",
      focusProbe: () => ({ ...liveFocus }),
    });
    await guardedDriver.observe();

    // Switch OS focus to a different app and make reactivation fail -> MUST block with focusBlocked=true and 0 chars leaked!
    liveFocus = { frontmostPid: 9999, frontmostApp: "OtherApp", focusedWindowId: "9999", secureEventInputEnabled: false };
    harness.setActivateSucceeds(false);
    const callsBeforeDrift = calls.length;
    const driftBlocked = await guardedDriver.executeBatch(
      [{ kind: "opencu_type", text: "MUST_NOT_LEAK" }],
      { requireFocusMatch: true, expectedFocus: { pid: 7742, appName: "DeckApp", windowId: "9102" } },
    );
    assert.equal(driftBlocked.ok, false);
    assert.equal(driftBlocked.focusBlocked, true, "D04: focus drift without recovery MUST return focusBlocked=true");
    assert.equal(
      calls.slice(callsBeforeDrift).some((c) => c.name === "type_text" || c.name === "paste"),
      false,
      "D04: 0 characters may leak when focus drifted",
    );

    // Now allow activate_app to restore focus -> MUST recover and deliver text cleanly!
    harness.setActivateSucceeds(true);
    harness.setOnActivateApp(() => {
      liveFocus = { frontmostPid: 7742, frontmostApp: "DeckApp", focusedWindowId: "9102", secureEventInputEnabled: false };
    });
    const driftRecovered = await guardedDriver.executeBatch(
      [{ kind: "opencu_type", text: "SAFE_DELIVERED" }],
      { requireFocusMatch: true, expectedFocus: { pid: 7742, appName: "DeckApp", windowId: "9102" } },
    );
    assert.equal(driftRecovered.ok, true);
    assert.equal(driftRecovered.focusRecovered, true, "D04: driver must report focusRecovered after reactivation");

    // P0-1 (QA-R1-1 Unconditional SecureEventInput / AXSecureTextField Hard Pause)
    liveFocus = {
      frontmostPid: 7742,
      frontmostApp: "DeckApp",
      focusedWindowId: "9102",
      focusedRole: "AXSecureTextField",
      secureEventInputEnabled: true,
    };
    const callsBeforeSecure = calls.length;
    const secureBlocked = await guardedDriver.executeBatch(
      [{ kind: "opencu_type", text: "secret-password-never-sent" }],
      { requireFocusMatch: false },
    );
    assert.equal(secureBlocked.ok, false);
    assert.equal(secureBlocked.secureInputBlocked, true, "QA-R1-1: SecureEventInput MUST hard-block unconditionally");
    assert.equal(
      calls.slice(callsBeforeSecure).some((c) => c.name === "type_text" || c.name === "paste"),
      false,
    );

    // P0-1 (D11 Mouse Wins `recordAgentPointer` + `restoreCursor`)
    liveFocus = { frontmostPid: 7742, frontmostApp: "DeckApp", focusedWindowId: "9102", secureEventInputEnabled: false };
    const takeoverGuard = new HumanTakeoverGuard({ initialPointer: { x: -1600, y: 198 } });
    const clickTracked = await guardedDriver.executeBatch(
      [{ kind: "opencu_click", point: { x: -1520, y: 240 } }],
      { takeoverGuard },
    );
    assert.equal(clickTracked.ok, true);
    // Because agent recorded pointer (-1520, 240), observing cursor at (-1520, 240) does NOT false-trigger Mouse Wins:
    assert.equal(takeoverGuard.observeCursorSnapshot(-1520, 240).triggered, false);
    // Whereas physical human mouse drift > 12pt immediately triggers PAUSED_BY_HUMAN:
    const humanDrift = takeoverGuard.observeCursorSnapshot(-1450, 240);
    assert.equal(humanDrift.triggered, true);
    assert.equal(humanDrift.state, "PAUSED_BY_HUMAN");
    await guardedDriver.restoreCursor({ x: -1600, y: 198 });
    assert.deepEqual(guardedDriver.restoredCursorPosition, { x: -1600, y: 198 });
    await guardedDriver.close();

    // P1-NEW-1: Production `host.ts -> runHostActionChain` passes BOTH `capture` AND `cuEngine` together.
    // Verify `OpenCuActionDriver.getFocusState()` STILL probes OpenCU `AXSecureTextField` / `secureInput`
    // while keeping `capture.listWindows()` authoritative for frontmost window Z-order (D04 Focus Drift)!
    let captureFrontmost: { id: string; pid: number; appName: string; title: string; isScreen?: boolean } = {
      id: "9102",
      pid: 7742,
      appName: "DeckApp",
      title: "Workbench",
      isScreen: false,
    };
    const fakeCapture = {
      listWindows: async () => [captureFrontmost],
    } as unknown as Parameters<typeof runHostActionChain>[1]["capture"];
    const coPassedDriver = new OpenCuActionDriver({
      cuEngine: engine,
      capture: fakeCapture,
      appName: "DeckApp",
    });
    await coPassedDriver.observe();

    // Switch focused element inside DeckApp to AXSecureTextField while DeckApp stays frontmost in `capture`
    harness.setSecureFieldFocused(true);
    const callsBeforeCoSecure = calls.length;
    const coSecureBlocked = await coPassedDriver.executeBatch(
      [{ kind: "opencu_type", text: "co-passed-secret-must-block" }],
      { requireFocusMatch: true, expectedFocus: { pid: 7742, appName: "DeckApp", windowId: "9102" } },
    );
    assert.equal(coSecureBlocked.ok, false);
    assert.equal(
      coSecureBlocked.secureInputBlocked,
      true,
      "P1-NEW-1: capture+cuEngine co-passed MUST still hard-block AXSecureTextField",
    );
    assert.equal(
      calls.slice(callsBeforeCoSecure).some((c) => c.name === "type_text" || c.name === "paste"),
      false,
      "P1-NEW-1: 0 chars may leak when password field is focused with capture+cuEngine",
    );

    // Clear password focus, then verify `capture.listWindows()` Z-order still catches foreign foreground app (D04)!
    harness.setSecureFieldFocused(false);
    captureFrontmost = { id: "9999", pid: 9999, appName: "OtherApp", title: "Other", isScreen: false };
    harness.setActivateSucceeds(false);
    const coDriftBlocked = await coPassedDriver.executeBatch(
      [{ kind: "opencu_type", text: "drift-must-block" }],
      { requireFocusMatch: true, expectedFocus: { pid: 7742, appName: "DeckApp", windowId: "9102" } },
    );
    assert.equal(coDriftBlocked.ok, false);
    assert.equal(coDriftBlocked.focusBlocked, true, "capture Z-order must remain authoritative for D04 focus drift");

    // Restore frontmost to DeckApp -> normal typing succeeds again
    harness.setActivateSucceeds(true);
    captureFrontmost = { id: "9102", pid: 7742, appName: "DeckApp", title: "Workbench", isScreen: false };
    const coNormalOk = await coPassedDriver.executeBatch(
      [{ kind: "opencu_type", text: "NORMAL_TEXT_OK" }],
      { requireFocusMatch: true, expectedFocus: { pid: 7742, appName: "DeckApp", windowId: "9102" } },
    );
    assert.equal(coNormalOk.ok, true);
    await coPassedDriver.close();

    // P0-1 (D07 Destructive Gate via runHostActionChain desktop route -> 0 OpenCU clicks)
    const callsBeforeD07 = calls.length;
    const d07Res = await runHostActionChain(
      {
        goal: "点击删除生产数据库",
        target: { mode: "desktop", appName: "DeckApp" },
        actions: [{ id: "click_del", kind: "desktop_click", label: "点击按钮", targetMode: "ax_ref" }],
        budgets: { maxSteps: 2 },
      },
      {
        cuEngine: engine,
        settleOptions: UNIT_SETTLE,
        mockPolicy: (req) => {
          const del = req.candidates.find((c) => c.rawId === "btn_delete_prod");
          return makeSimpleDecision("click_del", del?.ref ?? "none", false);
        },
      },
    );
    assert.equal(d07Res.status, "handoff_required", "D07: destructive desktop button MUST handoff via OpenCuActionDriver");
    assert.equal(
      calls.slice(callsBeforeD07).some((c) => c.name === "click" || c.name === "run_actions"),
      false,
      "D07: 0 OpenCU clicks may reach destructive button",
    );

    // 12-round mid-batch AbortSignal isolation stress test -> NEVER poisons user OpenCU session!
    for (let r = 0; r < OPENCU_ABORT_STRESS_ROUNDS; r += 1) {
      const stressDriver = new OpenCuActionDriver({ cuEngine: engine, appName: "DeckApp" });
      await stressDriver.observe();
      const ac = new AbortController();
      const tmr = setTimeout(() => ac.abort(`stress_abort_${r}`), 12);
      const res = await stressDriver.executeBatch(
        [
          { kind: "opencu_click", point: { x: -1600, y: 198 } },
          { kind: "wait", waitMs: 250 },
          { kind: "opencu_key", key: "Escape" },
        ],
        { signal: ac.signal },
      );
      clearTimeout(tmr);
      assert.equal(res.aborted, true, `round ${r} must abort cleanly`);
      assert.ok(res.stepsExecuted < 3, `round ${r} must not execute post-wait steps after abort`);
      await stressDriver.close();
    }

    const userAfter = await engine.act({
      agentKey: "__assistant__",
      tool: "get_app_state",
      args: { app: "DeckApp", includeScreenshot: true },
    });
    assert.equal(userAfter.ok, true, "User OpenCU session must remain 100% healthy after action-chain aborts");
    assert.equal(userAfter.ownership, "agentWorking");
    assert.notEqual(userAfter.errorCode, "STOPPED_BY_PERSON");

    await assert.rejects(
      () => runHostActionChain({ goal: "missing browser", target: { mode: "browser" } }, {}),
      ActionChainValidationError,
    );
  });

  test("3. P1-5 & P0-2(2): extractJsonObject balanced-brace parser, LiveLlmTacticalPlanner strict anti-wash & HTTP proxy support", async (t) => {
    // Balanced-brace edge cases: braces inside strings, escaped quotes, trailing extra `}`, leading junk `{bad}`
    const parsedBracesInString = extractJsonObject(
      'Note {ignored}\n{"chosenActionId":"combo_jump","rationale":"hold {D+Space} with \\"precision\\""} trailing } brace',
    );
    assert.deepEqual(parsedBracesInString, {
      chosenActionId: "combo_jump",
      rationale: 'hold {D+Space} with "precision"',
    });

    const parsedFenced = extractJsonObject('```json\n{"chosenActionId":"a","objective":"ok"}\n``` }');
    assert.deepEqual(parsedFenced, { chosenActionId: "a", objective: "ok" });
    assert.equal(extractJsonObject("not json at all }"), null);

    // Local mock LLM server supporting anti-wash scenarios + proxy inspection
    let responseMode: "valid_alt" | "empty" | "malformed" | "out_of_bounds" | "http_503" = "valid_alt";
    const llmServer = http.createServer((req, res) => {
      if (req.method !== "POST") {
        res.writeHead(200, { "Content-Type": "text/plain" });
        res.end("ok");
        return;
      }
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        if (responseMode === "http_503") {
          res.writeHead(503, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "unavailable" }));
          return;
        }
        const contentMap = {
          valid_alt: '{"chosenActionId":"action_b","objective":"LLM picked B","rationale":"better {ev}"}',
          empty: "",
          malformed: "I think you should jump right now!",
          out_of_bounds: '{"chosenActionId":"hallucinated_illegal_op","objective":"cheat"}',
        };
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ choices: [{ message: { content: contentMap[responseMode] } }] }));
      });
    });
    await new Promise<void>((resolve) => llmServer.listen(0, "127.0.0.1", resolve));
    t.after(
      () =>
        new Promise<void>((resolve) => {
          llmServer.closeAllConnections?.();
          llmServer.close(() => resolve());
        }),
    );
    const llmPort = (llmServer.address() as AddressInfo).port;

    // Local HTTP forward proxy to verify P1-5 proxy routing
    let proxyHitCount = 0;
    const proxyServer = http.createServer((req, res) => {
      if (req.method !== "POST") {
        res.writeHead(200, { "Content-Type": "text/plain" });
        res.end("ok");
        return;
      }
      proxyHitCount += 1;
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            choices: [
              { message: { content: '{"chosenActionId":"action_b","objective":"via proxy","rationale":"proxied"}' } },
            ],
          }),
        );
      });
    });
    await new Promise<void>((resolve) => proxyServer.listen(0, "127.0.0.1", resolve));
    t.after(
      () =>
        new Promise<void>((resolve) => {
          proxyServer.closeAllConnections?.();
          proxyServer.close(() => resolve());
        }),
    );
    const proxyPort = (proxyServer.address() as AddressInfo).port;

    const baseline: ShortHorizonPlanner<{ label: string }> = {
      name: "test-baseline",
      async plan() {
        return {
          id: "base",
          objective: "baseline objective",
          rationale: "baseline rationale",
          actions: [
            { id: "action_a", kind: "press", label: "Action A", key: "a", targetMode: "none" },
            { id: "action_b", kind: "press", label: "Action B", key: "b", targetMode: "none" },
          ],
          chosenActionId: "action_a",
          plannerSource: "strategy",
          plannerMs: 0,
        };
      },
    };

    const softPlanner = new LiveLlmTacticalPlanner({
      config: { baseUrl: `http://127.0.0.1:${llmPort}`, apiKey: "ephemeral-key", model: "test-model", fallbackOnError: true },
      fallback: baseline,
      stateSummarizer: (s) => s.label,
    });
    t.after(() => softPlanner.close());

    // Valid non-default choice -> plannerSource="llm" and honors "action_b"
    responseMode = "valid_alt";
    const gValid = await softPlanner.plan({ state: { label: "s1" }, history: [] });
    assert.equal(gValid.plannerSource, "llm");
    assert.equal(gValid.chosenActionId, "action_b");
    assert.equal(gValid.llmFallbackReason, undefined);

    // Empty output -> MUST NOT wash as "llm"!
    responseMode = "empty";
    const gEmpty = await softPlanner.plan({ state: { label: "s1" }, history: [] });
    assert.equal(gEmpty.plannerSource, "strategy_fallback");
    assert.equal(gEmpty.llmFallbackReason, "empty_llm_response");

    // Malformed non-JSON output -> MUST NOT wash as "llm"!
    responseMode = "malformed";
    const gBad = await softPlanner.plan({ state: { label: "s1" }, history: [] });
    assert.equal(gBad.plannerSource, "strategy_fallback");
    assert.equal(gBad.llmFallbackReason, "invalid_json_response");

    // Out-of-bounds action ID -> MUST NOT wash as "llm"!
    responseMode = "out_of_bounds";
    const gOob = await softPlanner.plan({ state: { label: "s1" }, history: [] });
    assert.equal(gOob.plannerSource, "strategy_fallback");
    assert.equal(gOob.llmFallbackReason, "out_of_bounds_action_id:hallucinated_illegal_op");

    // Strict mode (`fallbackOnError: false`) MUST throw on out-of-bounds action ID!
    const strictPlanner = new LiveLlmTacticalPlanner({
      config: { baseUrl: `http://127.0.0.1:${llmPort}`, apiKey: "ephemeral-key", model: "test-model", fallbackOnError: false },
      fallback: baseline,
      stateSummarizer: (s) => s.label,
    });
    t.after(() => strictPlanner.close());
    await assert.rejects(() => strictPlanner.plan({ state: { label: "s1" }, history: [] }), /out_of_bounds_action_id/);

    // HTTP proxy routing verification (non-loopback target routes via HTTP_PROXY)
    const proxiedPlanner = new LiveLlmTacticalPlanner({
      config: { baseUrl: "http://llm.example.test", apiKey: "ephemeral-key", model: "test-model", fallbackOnError: false },
      fallback: baseline,
      stateSummarizer: (s) => s.label,
      env: { HTTP_PROXY: `http://127.0.0.1:${proxyPort}` },
    });
    t.after(() => proxiedPlanner.close());
    assert.equal(proxiedPlanner.viaProxy, true);
    const gProxied = await proxiedPlanner.plan({ state: { label: "s1" }, history: [] });
    assert.equal(gProxied.plannerSource, "llm");
    assert.equal(gProxied.chosenActionId, "action_b");
    assert.equal(proxyHitCount, 1);

    assert.equal(resolveLiveLlmPlannerConfigFromEnv({}), null);
  });

  test("4. Mahjong exact shanten, agari, tenpai waits, and ukeire tile-efficiency invariants", () => {
    const winningHand = [0, 1, 2, 12, 13, 14, 24, 25, 26, 4, 4, 4, 10, 10];
    assert.equal(calculateMahjongShanten(tilesToCounts(winningHand), 0), -1);

    const chiitoiWin = [0, 0, 4, 4, 9, 9, 14, 14, 20, 20, 27, 27, 33, 33];
    assert.equal(calculateMahjongShanten(tilesToCounts(chiitoiWin), 0), -1);

    const tenpai13 = [0, 1, 2, 12, 13, 14, 24, 25, 26, 10, 10, 3, 4];
    assert.equal(calculateMahjongShanten(tilesToCounts(tenpai13), 0), 0);
    assert.deepEqual(findMahjongWaits(tenpai13, 0), [2, 5]);

    const hand14WithHonor = [...tenpai13, 27];
    const evals = evaluateMahjongDiscards(hand14WithHonor, 0, tilesToCounts(hand14WithHonor));
    assert.equal(evals[0]?.tile, 27, `expected isolated East(27) as top discard, got ${evals[0]?.tileName}`);
    assert.equal(evals[0]?.shantenAfter, 0);
    assert.equal(evals[0]?.ukeire, 7, "3 remaining copies of 3m (1 in 123m) + 4 copies of 6m = 7 unseen ukeire");
  });

  test("5. Real Headless Chrome: BrowserActionDriver P1 guards + Game A (1A CDP & 1B Pure Pixel-Vision) + Game B (Pure DOM Mahjong) + Real HTTP Backend & Production tacticalPlanner Wiring", async (t) => {
    const profileDir = mkdtempSync(join(tmpdir(), "hp-test-real-games-"));
    const arena = await startRealGameArenaServer();
    const browserEngine = new AiBrowserEngine({ profileRoot: profileDir });

    t.after(async () => {
      try {
        await Promise.resolve(browserEngine.shutdown());
      } catch {
        // ignore shutdown races
      }
      await arena.close();
      try {
        rmSync(profileDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      } catch {
        // Windows/macOS Chrome profile lockfiles may settle briefly
      }
    });

    // --- 5A: P1-4 Retina DPR contentScale + captureFrame explicit error propagation + P1-1 Ephemeral cleanup ---
    const retinaDriver = new BrowserActionDriver({
      engine: browserEngine,
      url: arena.marioUrl,
      agentKey: "test-retina",
      profileMode: "ephemeral",
      viewport: { width: 640, height: 360, dpr: 2 },
    });
    const { session: retinaSess } = await retinaDriver.ensureSession();
    const retinaFrame = await retinaDriver.captureFrame();
    assert.equal(retinaFrame.geometry.contentScale, 2, "P1-4: Retina viewport dpr=2 must propagate to geometry.contentScale");

    // P1-4: captureFrame MUST throw explicitly if CDP captureScreenshot fails (never silently return stale frame!)
    const origCapture = retinaSess.captureScreenshot.bind(retinaSess);
    retinaSess.captureScreenshot = async () => {
      throw new Error("simulated_cdp_screenshot_crash");
    };
    await assert.rejects(() => retinaDriver.captureFrame(), /simulated_cdp_screenshot_crash/);
    retinaSess.captureScreenshot = origCapture;

    // P1-2: Unsupported desktop-only action kind MUST fail explicitly (never silently skipped!)
    const badBrowserStep = await retinaDriver.executeBatch([{ kind: "desktop_focus_app", appName: "Finder" }], {
      captureFrameAfter: false,
    });
    assert.equal(badBrowserStep.ok, false);
    assert.equal(badBrowserStep.stepsExecuted, 0);
    assert.match(badBrowserStep.error ?? "", /does not support action kind/i);

    // P1-2: Post-navigate auth-gate re-check inside executeBatch blocks password fill!
    const navAuthBlock = await retinaDriver.executeBatch(
      [
        { kind: "navigate", url: arena.authGateUrl },
        { kind: "fill", target: "#secret-pw", text: "must_never_type" },
      ],
      { captureFrameAfter: false },
    );
    assert.equal(navAuthBlock.ok, false);
    assert.equal(navAuthBlock.secureInputBlocked, true, "P1-2: navigating to password page inside batch MUST trip auth gate");
    assert.equal(await retinaSess.evalJson<string>("document.getElementById('secret-pw').value"), "");

    // P1-1: Closing ephemeral BrowserActionDriver MUST close its auto-opened space (0 leaked spaces!)
    await retinaDriver.close();
    const spacesAfterRetinaClose = (await browserEngine.getStatus({ includePreviews: false })).spaces;
    assert.equal(spacesAfterRetinaClose.length, 0, "P1-1: ephemeral browser space must be closed on driver.close()");

    // --- 5B: Game A — Suite 1A (CDP Physics, Variable-Height Gravity, W/A/D/Space, Burst, Abort) ---
    const marioDriver = new BrowserActionDriver({
      engine: browserEngine,
      url: arena.marioUrl,
      agentKey: "test-mario",
      profileMode: "ephemeral",
      viewport: { width: 1060, height: 680, dpr: 1 },
    });
    const { session: marioSession, spaceId: marioSpaceId, page: marioPage } = await marioDriver.ensureSession();

    const marioInitialObs = await marioDriver.observe({ includeVisual: true });
    const canvasRect = marioInitialObs.axRoots.find((n) => n.role === "canvas")!.bounds;

    // Variable-height gravity proof: sustained D+Space reaches strictly higher than short Space tap
    await marioSession.evalJson("window.__marioLoadLevel(0)");
    await marioSession.evalJson(`(function(){
      window.__minY = 9999;
      window.__trackStop = false;
      function sample(){
        const s = window.__marioReadState();
        if (s.player.y < window.__minY) window.__minY = s.player.y;
        if (!window.__trackStop) requestAnimationFrame(sample);
      }
      requestAnimationFrame(sample);
      return true;
    })()`);
    await marioDriver.executeBatch([{ kind: "key_hold", keys: ["Space"], holdMs: 28 }, { kind: "wait", waitMs: 750 }], { captureFrameAfter: false });
    const tapMinY = await marioSession.evalJson<number>("window.__minY");
    await marioSession.evalJson("window.__minY = 9999; true;");
    await marioDriver.executeBatch([{ kind: "key_hold", keys: ["d", "Space"], holdMs: 380 }, { kind: "wait", waitMs: 750 }], { captureFrameAfter: false });
    const holdMinY = await marioSession.evalJson<number>("window.__trackStop = true; window.__minY;");
    assert.ok(holdMinY < tapMinY - 25, `sustained hold must jump strictly higher than tap (hold=${holdMinY}, tap=${tapMinY})`);

    // 4-Key W/A/D/Space combo hold fidelity
    await marioSession.evalJson("window.__marioLoadLevel(0)");
    await marioDriver.executeBatch([{ kind: "key_hold", keys: ["d"], holdMs: 220 }], { captureFrameAfter: false });
    const startSt = await marioSession.evalJson<MarioGameState>("window.__marioReadState()");
    await marioDriver.executeBatch([{ kind: "key_hold", keys: ["d", "w"], holdMs: 260 }, { kind: "wait", waitMs: 500 }], { captureFrameAfter: false });
    const afterDw = await marioSession.evalJson<MarioGameState>("window.__marioReadState()");
    assert.ok(afterDw.player.x > startSt.player.x + 30);
    await marioDriver.executeBatch([{ kind: "key_hold", keys: ["a", "w"], holdMs: 240 }, { kind: "wait", waitMs: 500 }], { captureFrameAfter: false });
    const afterAw = await marioSession.evalJson<MarioGameState>("window.__marioReadState()");
    assert.ok(afterAw.player.x < afterDw.player.x - 20);
    await marioDriver.executeBatch([{ kind: "key_hold", keys: ["d", "Space"], holdMs: 280 }], { captureFrameAfter: false });
    const afterCombo = await marioSession.evalJson<MarioGameState>("window.__marioReadState()");
    const codes = new Set(afterCombo.telemetry.distinctCodes);
    for (const reqCode of ["KeyW", "KeyA", "KeyD", "Space"]) {
      assert.ok(codes.has(reqCode), `expected CDP key code ${reqCode}`);
    }
    assert.equal(afterCombo.telemetry.heldKeys.length, 0);

    // CDP Batch Burst Throughput + Mid-Hold AbortSignal Emergency Stop
    await marioSession.evalJson("window.__marioLoadLevel(0)");
    const burst = await marioDriver.executeBatch(
      Array.from({ length: 24 }, (_, i) =>
        i % 2 === 0
          ? { kind: "press" as const, key: "d" }
          : { kind: "mouse_move" as const, point: { x: 220 + i * 8, y: 260 } },
      ),
      { captureFrameAfter: false },
    );
    assert.equal(burst.ok, true);
    assert.equal(burst.stepsExecuted, 24);
    assert.ok(burst.actionsPerSec > 15);

    await marioSession.evalJson("window.__marioLoadLevel(0)");
    const abortAc = new AbortController();
    const abortTmr = setTimeout(() => abortAc.abort("test_emergency_stop"), ABORT_DELAY_MS);
    const abortOutcome = await marioDriver.executeBatch(
      [
        { kind: "key_hold", keys: ["d", "Space"], holdMs: ABORT_HOLD_MS },
        { kind: "key_hold", keys: ["d"], holdMs: 400 },
      ],
      { signal: abortAc.signal, captureFrameAfter: false },
    );
    clearTimeout(abortTmr);
    assert.equal(abortOutcome.aborted, true);
    assert.ok(typeof abortOutcome.abortLatencyMs === "number" && abortOutcome.abortLatencyMs <= ABORT_LATENCY_CAP_MS);
    const afterAbort = await marioSession.evalJson<MarioGameState>("window.__marioReadState()");
    assert.equal(afterAbort.telemetry.heldKeys.length, 0);

    // --- 5C: Game A — Suite 1B (Zero-Memory-Backdoor Pure Pixel-Vision 3-Level Clear!) ---
    const marioPlanner = new MarioPixelVisionPlanner();
    let totalCoinsCollected = 0;
    let totalCoinsPossible = 0;
    for (let lvl = 0; lvl < MARIO_LEVEL_COUNT; lvl += 1) {
      await marioSession.evalJson(`window.__marioLoadLevel(${lvl})`);
      const history: string[] = [];
      for (let cycle = 0; cycle < MARIO_MAX_CYCLES; cycle += 1) {
        const frame = await marioDriver.captureFrame();
        const perceived = perceiveMarioFromJpegBuffer({
          jpegBytes: frame.jpegBytes!,
          canvasRect,
          contentScale: frame.geometry.contentScale,
        });
        if (perceived.cleared) break;
        const goal = await marioPlanner.plan({
          state: perceived,
          frameJpegBase64: frame.jpegBytes!.toString("base64"),
          history,
        });
        assert.ok(goal.actions.length >= 2, `Mario decision point "${goal.id}" must offer >= 2 candidate actions`);
        const runRes = await executeTacticalGoalWithActionChain({
          goal,
          driver: marioDriver,
          target: { mode: "browser", spaceId: marioSpaceId, page: marioPage },
          safetyPolicy: GAME_SAFETY_POLICY,
          settleOptions: FAST_SETTLE,
        });
        history.push(`${goal.id}:${runRes.status}`);
      }
      const graded = await marioSession.evalJson<MarioGameState>("window.__marioReadState()");
      assert.equal(graded.telemetry.readStateCalls, 1, `Level ${lvl}: ZERO window.__marioReadState() calls allowed during gameplay!`);
      assert.equal(graded.status, "cleared", `Pure pixel-vision Mario must clear level ${lvl}`);
      assert.equal(graded.telemetry.heldKeys.length, 0);
      totalCoinsCollected += graded.coinsCollected;
      totalCoinsPossible += graded.coinsTotal;
    }
    assert.ok(totalCoinsCollected / Math.max(1, totalCoinsPossible) >= 0.6);
    await marioDriver.close();

    // --- 5D: Game B — Zero-Memory-Backdoor Pure DOM-Observation Mahjong (5 Seeded Hands!) ---
    const mjDriver = new BrowserActionDriver({
      engine: browserEngine,
      url: arena.mahjongUrl,
      agentKey: "test-mahjong",
      profileMode: "ephemeral",
      viewport: { width: 1140, height: 760, dpr: 1 },
    });
    const { session: mjSession, spaceId: mjSpaceId, page: mjPage } = await mjDriver.ensureSession();
    const mjPlanner = new MahjongDomTacticalPlanner();
    let handsReduced = 0;
    let handsTenpaiOrWin = 0;
    let totalValidDiscards = 0;
    let totalIllegalActions = 0;

    for (const seed of MAHJONG_BENCH_SEEDS) {
      await mjSession.evalJson(`window.__mahjongStart(${seed})`);
      const history: string[] = [];
      for (let turn = 0; turn < MAHJONG_MAX_TURNS; turn += 1) {
        const obs = await mjDriver.observe({ includeVisual: true });
        const perceived = parseMahjongStateFromDomObservation(obs);
        if (perceived.phase === "finished" || perceived.outcome !== "playing") break;
        const goal = await mjPlanner.plan({
          state: perceived,
          frameJpegBase64: obs.latestFrame?.jpegBytes?.toString("base64"),
          history,
        });
        assert.ok(goal.actions.length >= 2, `Mahjong decision point "${goal.id}" must offer >= 2 candidate actions`);
        const runRes = await executeTacticalGoalWithActionChain({
          goal,
          driver: mjDriver,
          target: { mode: "browser", spaceId: mjSpaceId, page: mjPage },
          safetyPolicy: GAME_SAFETY_POLICY,
          settleOptions: FAST_SETTLE,
        });
        history.push(`${goal.id}:${runRes.status}`);
      }
      const graded = await mjSession.evalJson<MahjongGameState>("window.__mahjongReadState()");
      assert.equal(graded.telemetry.readStateCalls, 1, `Mahjong seed ${seed}: ZERO window.__mahjongReadState() calls allowed during gameplay!`);
      assert.equal(graded.phase, "finished");
      if (graded.minShanten < graded.initialShanten) handsReduced += 1;
      if (graded.outcome === "tsumo" || graded.outcome === "ron" || graded.outcome === "ryuukyoku_tenpai" || graded.minShanten <= 0) {
        handsTenpaiOrWin += 1;
      }
      totalValidDiscards += graded.telemetry.validDiscards;
      totalIllegalActions += graded.telemetry.illegalActions;
    }
    assert.equal(totalIllegalActions, 0);
    assert.ok(totalValidDiscards >= 30);
    assert.ok(handsReduced / MAHJONG_BENCH_SEEDS.length >= 0.8);
    assert.ok(handsTenpaiOrWin / MAHJONG_BENCH_SEEDS.length >= 0.6);

    // --- 5E: P0-2(3) Real HTTP DecisionBackend + Production runHostActionChain(tacticalPlanner: { enabled: true }) ---
    let decisionBackendHits = 0;
    let tacticalPlannerHits = 0;
    let seenPlannerImage = false;
    const realHttpBackendServer = http.createServer((req, res) => {
      if (req.method !== "POST") {
        res.writeHead(200, { "Content-Type": "text/plain" });
        res.end("ok");
        return;
      }
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const rawBody = Buffer.concat(chunks).toString("utf8").trim();
        if (!rawBody) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end("{}");
          return;
        }
        const body = JSON.parse(rawBody) as {
          messages?: Array<{ role?: string; content?: unknown }>;
        };
        const sysMsg = String(body.messages?.[0]?.content ?? "");
        if (sysMsg.includes("selecting a legal short-horizon action")) {
          tacticalPlannerHits += 1;
          const userContent = body.messages?.[1]?.content;
          if (Array.isArray(userContent)) {
            seenPlannerImage = userContent.some(
              (p) =>
                p &&
                typeof p === "object" &&
                (p as { type?: string }).type === "image_url" &&
                String((p as { image_url?: { url?: string } }).image_url?.url ?? "").startsWith("data:image/jpeg;base64,"),
            );
          }
          const textPart = Array.isArray(userContent) ? String((userContent[0] as { text?: string })?.text ?? "") : "";
          const allowedMatch = /Allowed action IDs:\s*(\[[^\]]+\])/.exec(textPart);
          const allowed = allowedMatch ? (JSON.parse(allowedMatch[1]!) as string[]) : ["click_safe"];
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      chosenActionId: allowed[0],
                      objective: "LLM 实时短时规划：点击目标牌",
                      rationale: "real HTTP tactical planner",
                    }),
                  },
                },
              ],
            }),
          );
          return;
        }
        // Real Lower-Tier DecisionBackend (openai_json) response!
        decisionBackendHits += 1;
        const done = decisionBackendHits >= 2;
        const userStr = String(body.messages?.[0]?.content ?? "");
        const parsedPrompt = JSON.parse(userStr) as {
          questions?: {
            action_id?: { criteria?: Record<string, string> };
            target_ref?: { criteria?: Record<string, string> };
          };
        };
        const actIds = Object.keys(parsedPrompt.questions?.action_id?.criteria ?? {});
        const refKeys = Object.keys(parsedPrompt.questions?.target_ref?.criteria ?? {}).filter((k) => k !== "none");
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    answers: {
                      done: { noul: done ? 0.98 : 0.03, confidence: 0.96 },
                      risk_gate: { noul: 0.01, confidence: 0.98 },
                      action_id: { choice: actIds[0] ?? "click_tile", confidence: 0.96, probabilities: { [actIds[0] ?? "click_tile"]: 0.96 } },
                      target_ref: { choice: refKeys[0] ?? "none", confidence: 0.95, none_probability: 0.01, probabilities: { [refKeys[0] ?? "none"]: 0.95 } },
                    },
                  }),
                },
              },
            ],
          }),
        );
      });
    });
    await new Promise<void>((resolve) => realHttpBackendServer.listen(0, "127.0.0.1", resolve));
    t.after(
      () =>
        new Promise<void>((resolve) => {
          realHttpBackendServer.closeAllConnections?.();
          realHttpBackendServer.close(() => resolve());
        }),
    );
    const httpPort = (realHttpBackendServer.address() as AddressInfo).port;

    await mjSession.evalJson("window.__mahjongStart(101)");
    const prodDualLayerRes = await runHostActionChain(
      {
        goal: "通过生产双层战术规划与真实 HTTP 决策后端打出首张手牌",
        target: { mode: "browser", spaceId: mjSpaceId, page: mjPage },
        actions: [
          { id: "click_tile", kind: "click", label: "点击手牌", targetMode: "dom_ref" },
          { id: "wait_turn", kind: "wait", label: "等待", targetMode: "none", waitMs: 40 },
        ],
        backend: {
          provider: "openai_json",
          baseUrl: `http://127.0.0.1:${httpPort}`,
          model: "real-http-decision-backend",
          apiKeyEnv: "TEST_REAL_BACKEND_KEY",
        },
        tacticalPlanner: {
          enabled: true,
          baseUrl: `http://127.0.0.1:${httpPort}`,
          model: "real-http-tactical-planner",
          apiKeyEnv: "TEST_REAL_BACKEND_KEY",
          fallbackOnError: false,
        },
        budgets: { maxSteps: 4 },
      },
      {
        browserEngine,
        env: { TEST_REAL_BACKEND_KEY: "ephemeral-ci-token" },
        settleOptions: FAST_SETTLE,
      },
    );
    assert.equal(prodDualLayerRes.status, "done");
    assert.equal(tacticalPlannerHits, 1, "Production runHostActionChain must invoke upper-tier tactical planner");
    assert.equal(seenPlannerImage, true, "Upper-tier tactical planner must receive real CDP JPEG screenshot");
    assert.ok(decisionBackendHits >= 2, "Lower-tier executor must call real HTTP DecisionBackend (never hardcoded mock)");

    await mjDriver.close();

    // --- 5F: P1-1 Ephemeral Space Cleanup + Non-Bypassable Browser Safety Gate via runHostActionChain ---
    const safetyRes = await runHostActionChain(
      {
        goal: "点击删除按钮",
        target: { mode: "browser", url: arena.safetyUrl },
        actions: [{ id: "click_danger", kind: "click", label: "点击按钮", targetMode: "dom_ref" }],
        budgets: { maxSteps: 2 },
      },
      {
        browserEngine,
        settleOptions: FAST_SETTLE,
        mockPolicy: (req) => {
          const danger = req.candidates.find((c) => c.rawId === "danger-delete");
          return makeSimpleDecision("click_danger", danger?.ref ?? req.candidates[0]?.ref ?? "none", false);
        },
      },
    );
    assert.equal(safetyRes.status, "handoff_required", "Destructive browser button MUST trigger safety handoff");
    assert.equal(
      (await browserEngine.getStatus({ includePreviews: false })).spaces.length,
      0,
      "P1-1: runHostActionChain must auto-close ephemeral browser space on handoff/exit (0 leaks)",
    );

    // Explicit space safety check (safe click works, password input unconditionally pauses)
    const openedSafe = await browserEngine.act({
      op: "open",
      url: arena.safetyUrl,
      actor: "agent",
      agentKey: "test-safety-explicit",
      profileMode: "ephemeral",
    });
    assert.equal(openedSafe.ok, true);
    const safetySess = browserEngine.getActiveSession(openedSafe.spaceId)!;

    let safeDone = false;
    const safeRes = await runHostActionChain(
      {
        goal: "点击安全检查按钮",
        target: { mode: "browser", spaceId: openedSafe.spaceId },
        actions: [{ id: "click_safe", kind: "click", label: "点击安全按钮", targetMode: "dom_ref" }],
        budgets: { maxSteps: 3 },
      },
      {
        browserEngine,
        settleOptions: FAST_SETTLE,
        mockPolicy: (req) => {
          if (safeDone) return makeSimpleDecision("click_safe", "none", true);
          safeDone = true;
          const safeBtn = req.candidates.find((c) => c.rawId === "safe-ping");
          return makeSimpleDecision("click_safe", safeBtn?.ref ?? "none", false);
        },
      },
    );
    assert.equal(safeRes.status, "done");
    assert.equal(await safetySess.evalJson<number>("window.__safeClicks"), 1);
    assert.equal(await safetySess.evalJson<number>("window.__dangerClicks"), 0);

    await safetySess.evalJson("window.__enablePasswordField()");
    const pwRes = await runHostActionChain(
      {
        goal: "输入内容",
        target: { mode: "browser", spaceId: openedSafe.spaceId },
        actions: [{ id: "type_any", kind: "fill", label: "填写", targetMode: "none", text: "abc" }],
        budgets: { maxSteps: 2 },
      },
      {
        browserEngine,
        settleOptions: FAST_SETTLE,
        mockPolicy: () => makeSimpleDecision("type_any", "none", false),
      },
    );
    assert.equal(pwRes.status, "handoff_required", "Focused password input MUST unconditionally pause browser action chain");

    await browserEngine.act({ op: "finish", spaceId: openedSafe.spaceId, actor: "agent", agentKey: "test-safety-explicit" });
    assert.equal((await browserEngine.getStatus({ includePreviews: false })).spaces.length, 0);
  });
});
