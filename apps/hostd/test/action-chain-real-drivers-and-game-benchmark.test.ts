/**
 * Permanent Regression & Real-Chrome Dual-Layer Game Benchmark Suite:
 * 1. Additive Action-Chain protocol validation (`key_down`, `key_up`, `key_hold`, `drag`, `keys`, `holdMs`)
 * 2. Production `OpenCuActionDriver` wired to real `ComputerUseEngine` (MCP JSON-RPC 2.0 stdio):
 *    - Real window screenshot capture (PNG & JPEG) + active post-click frame pull (`主动催帧`)
 *    - Multi-display Retina 2x & negative-origin coordinate space mapping (<0.5pt error)
 *    - Atomic `run_actions` batching + CJK `paste(format:"text")`
 *    - Emergency-stop isolation stress test (aborting action chains NEVER poisons user OpenCU sessions!)
 *    - `runHostActionChain` dual-driver routing (`desktop` -> `OpenCuActionDriver`, `browser` -> `BrowserActionDriver`)
 * 3. Production `BrowserActionDriver` + Real Headless Chrome:
 *    - Game A: Real 60fps HTML5 Canvas Mario-style platformer (variable-height gravity, W/A/D/Space
 *      simultaneous combo holds, 3-level Dual-Layer clear rate, coin rate, batch throughput,
 *      mid-hold `AbortSignal` emergency stop latency & 0 stuck keys, non-bypassable browser safety gate)
 *    - Game B: Real 14-tile Mahjong strategy table (exact shanten/agari/ukeire invariants,
 *      5-hand Dual-Layer shanten reduction, 100% legal discard compliance, real Pon/Ron/Tsumo clicks,
 *      Win/Tenpai attainment)
 * 4. `LiveLlmTacticalPlanner` multimodal HTTP Keep-Alive contract + graceful fallback
 */
import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
  LiveLlmTacticalPlanner,
  OpenCuActionDriver,
  resolveLiveLlmPlannerConfigFromEnv,
  runHostActionChain,
  type DecisionResponse,
} from "../src/actionChain/index.ts";
import {
  calculateMahjongShanten,
  evaluateMahjongDiscards,
  findMahjongWaits,
  MAHJONG_BENCH_SEEDS,
  MahjongTacticalStrategyPlanner,
  MARIO_LEVEL_COUNT,
  MarioTacticalStrategyPlanner,
  startRealGameArenaServer,
  summarizeMahjongStateForPlanner,
  tilesToCounts,
  type MahjongGameState,
  type MarioGameState,
} from "./helpers/realGameArenas.ts";

const FAST_SETTLE = { onsetCapMs: 25, quiescenceCapMs: 45, pollIntervalMs: 8 };
const UNIT_SETTLE = { onsetCapMs: 5, quiescenceCapMs: 10, pollIntervalMs: 1 };
const MARIO_MAX_CYCLES = 42;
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
}) {
  const winRect = opts?.windowRect ?? { x: -1920, y: -120, width: 1280, height: 720 };
  const calls: Array<{ name: string; arguments: Record<string, unknown> }> = [];
  let bgColor: [number, number, number] = [24, 48, 86];
  let mutationCount = 0;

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
          if (call.name === "get_app_state") {
            const img = call.arguments.includeScreenshot
              ? makeSolidPngBase64(OPENCU_IMG_W, OPENCU_IMG_H, bgColor)
              : undefined;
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
                "opencu/elements": [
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
                ],
              },
            });
            continue;
          }
          if (call.name === "click" || call.name === "run_actions" || call.name === "drag" || call.name === "scroll") {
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

  return { engine, calls };
}

describe("Wave 2: Real Action-Chain Dual Drivers & Playable HTML5 Game Benchmarks", () => {
  test("1. Protocol schema accepts additive browser/game/OpenCU verbs & rejects out-of-bounds parameters", () => {
    const normalized = validateAndNormalizeActionChainParams({
      goal: "Execute combo jump and drag",
      target: { mode: "browser", url: "http://127.0.0.1:8080/mario" },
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
    assert.equal(normalized.actions[0]?.microBatch?.length, 4);
    assert.equal(normalized.actions[1]?.button, "right");

    // Reject oversized chord keys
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

    // Reject holdMs above hard cap
    assert.throws(
      () =>
        validateAndNormalizeActionChainParams({
          goal: "bad hold",
          actions: [{ id: "over_hold", kind: "key_hold", label: "Over hold", key: "d", holdMs: ACTION_CHAIN_MAX_HOLD_MS + 1 }],
        }),
      ActionChainValidationError,
    );

    // Reject embedded credentials in target.url
    assert.throws(
      () =>
        validateAndNormalizeActionChainParams({
          goal: "bad url",
          target: { mode: "browser", url: "https://user:pass@pocket.example.com/app" },
        }),
      ActionChainValidationError,
    );
  });

  test("2. OpenCuActionDriver + real ComputerUseEngine: post-click active frame pull, multi-display coords, run_actions batch & non-poisoning abort stress", async (t) => {
    const { engine, calls } = createFakeOpenCuMcpServer({
      windowRect: { x: -1920, y: -120, width: 1280, height: 720 },
      contentRectPx: { x: 20, y: 10, width: 600, height: 340 },
      elementsCoordSpace: "image_px",
    });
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
    assert.equal(obs.axRoots.length, 1);
    const frameBefore = obs.latestFrame;
    const seqBefore = driver.frameSlot.sequence;

    // Verify exact multi-display Retina + contentRectPx inverse mapping (<0.5pt error)
    const testLogical = driver.mapImagePixelToLogical(320, 180); // exact center of contentRectPx (20+300, 10+170)
    assert.ok(Math.abs(testLogical.x - (-1920 + 640)) < 0.5, `unexpected x=${testLogical.x}`);
    assert.ok(Math.abs(testLogical.y - (-120 + 360)) < 0.5, `unexpected y=${testLogical.y}`);

    // Verify coordinate-space modes (`window_logical`, `image_px`, `norm1000`)
    const imgDriver = new OpenCuActionDriver({
      cuEngine: engine,
      appName: "DeckApp",
      coordSpace: "image_px",
    });
    await imgDriver.observe();
    const mappedBackPx = imgDriver.mapLogicalPointToOpenCuCoords(testLogical);
    assert.ok(Math.abs(mappedBackPx.x - 320) < 0.5 && Math.abs(mappedBackPx.y - 180) < 0.5);
    await imgDriver.closeIsolatedSession();

    // Execute batch click + CJK text paste + hotkey through runHostActionChain (verifies desktop routing!)
    let stepCall = 0;
    const chainRes = await runHostActionChain(
      {
        goal: "点击 Apply Changes 并输入中文备注",
        target: { mode: "desktop", appName: "DeckApp" },
        actions: [
          {
            id: "batch_apply",
            kind: "batch",
            label: "点击并粘贴中文确认",
            targetMode: "ax_ref",
            microBatch: [
              { kind: "opencu_click" },
              { kind: "opencu_type", text: "真机双驱动压测通过" },
              { kind: "opencu_key", key: "Return" },
            ],
          },
        ],
        budgets: { maxSteps: 3 },
      },
      {
        cuEngine: engine,
        settleOptions: UNIT_SETTLE,
        mockPolicy: (req) => {
          stepCall += 1;
          return makeSimpleDecision("batch_apply", req.candidates[0]?.ref ?? "none", stepCall >= 2);
        },
      },
    );
    assert.equal(chainRes.status, "done");

    const runActionsCall = calls.find((c) => c.name === "run_actions");
    assert.ok(runActionsCall, "Multi-step desktop microBatch must invoke OpenCU run_actions");
    const batchActions = runActionsCall.arguments.actions as Array<Record<string, unknown>>;
    assert.ok(batchActions.some((a) => a.method === "click"), "batch must include click");
    assert.ok(
      batchActions.some((a) => a.method === "paste" && a.format === "text" && a.text === "真机双驱动压测通过"),
      "CJK text must route through OpenCU paste(format:'text')",
    );
    assert.ok(batchActions.some((a) => a.method === "press_key" && a.key === "Return"), "batch must include Return");

    // Verify direct driver post-click active frame pull (`主动催帧`)
    const directRes = await driver.executeBatch([
      { kind: "opencu_click", point: { x: -1600, y: 198 } },
      { kind: "opencu_scroll", scrollDelta: { dx: 0, dy: 240 } },
    ]);
    assert.equal(directRes.ok, true);
    assert.equal(directRes.postActionFramePulled, true, "click without inline screenshot MUST trigger active frame pull");
    assert.ok(driver.postActionFramePulls >= 1);
    assert.ok(driver.frameSlot.sequence > seqBefore, "frameSlot sequence must advance after post-click frame pull");
    const frameAfter = driver.frameSlot.peek()!;
    const mad = computeTrimmedMad(frameBefore.thumb64x40, frameAfter.thumb64x40);
    assert.ok(mad > 0.05, `expected visual delta after click frame pull, got trimmedMAD=${mad}`);
    await driver.closeIsolatedSession();

    // Stress test: 12 rapid mid-batch AbortSignal cancellations MUST NEVER poison user/assistant OpenCU session!
    for (let r = 0; r < OPENCU_ABORT_STRESS_ROUNDS; r += 1) {
      const stressDriver = new OpenCuActionDriver({
        cuEngine: engine,
        appName: "DeckApp",
      });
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
      await stressDriver.closeIsolatedSession();
    }

    // Verify user/assistant OpenCU session is 100% healthy and NEVER latched with STOPPED_BY_PERSON
    const userAfter = await engine.act({
      agentKey: "__assistant__",
      tool: "get_app_state",
      args: { app: "DeckApp", includeScreenshot: true },
    });
    assert.equal(userAfter.ok, true, "User OpenCU session must stay healthy after action-chain aborts");
    assert.equal(userAfter.ownership, "agentWorking");
    assert.notEqual(userAfter.errorCode, "STOPPED_BY_PERSON");

    // Verify a brand-new OpenCuActionDriver run also works cleanly after all aborts
    const freshDriver = new OpenCuActionDriver({ cuEngine: engine, appName: "DeckApp" });
    const freshObs = await freshDriver.observe();
    assert.ok(freshObs.latestFrame);
    await freshDriver.closeIsolatedSession();

    // Verify missing browserEngine fails validation cleanly
    await assert.rejects(
      () => runHostActionChain({ goal: "missing browser", target: { mode: "browser" } }, {}),
      ActionChainValidationError,
    );
  });

  test("3. Mahjong exact shanten, agari, tenpai waits, and ukeire tile-efficiency invariants", () => {
    // Winning 4-meld + 1-pair hand (123m 456p 789s 555m 22p -> shanten = -1)
    const winningHand = [0, 1, 2, 12, 13, 14, 24, 25, 26, 4, 4, 4, 10, 10];
    assert.equal(calculateMahjongShanten(tilesToCounts(winningHand), 0), -1);

    // Winning Seven Pairs hand -> shanten = -1
    const chiitoiWin = [0, 0, 4, 4, 9, 9, 14, 14, 20, 20, 27, 27, 33, 33];
    assert.equal(calculateMahjongShanten(tilesToCounts(chiitoiWin), 0), -1);

    // Tenpai ryanmen hand (123m 456p 789s 22p + 45m -> waits on 3m(2) and 6m(5))
    const tenpai13 = [0, 1, 2, 12, 13, 14, 24, 25, 26, 10, 10, 3, 4];
    assert.equal(calculateMahjongShanten(tilesToCounts(tenpai13), 0), 0);
    assert.deepEqual(findMahjongWaits(tenpai13, 0), [2, 5]);

    // Isolated honor (East=27) MUST be ranked as optimal discard over connected ryanmen 45m!
    const hand14WithHonor = [...tenpai13, 27];
    const evals = evaluateMahjongDiscards(hand14WithHonor, 0, tilesToCounts(hand14WithHonor));
    assert.equal(evals[0]?.tile, 27, `expected isolated East(27) as top discard, got ${evals[0]?.tileName}`);
    assert.equal(evals[0]?.shantenAfter, 0);
    assert.equal(evals[0]?.ukeire, 7, "3 remaining copies of 3m (1 in 123m) + 4 copies of 6m = 7 unseen ukeire");
  });

  test("4. Real Headless Chrome: BrowserActionDriver + Game A (Mario 3 Levels, W/A/D/Space Holds, Burst, Abort, Safety Gate) + Game B (Mahjong 5 Hands) + LiveLlmTacticalPlanner", async (t) => {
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

    // --- 4A: Game A (Mario Platformer) in Real Headless Chrome ---
    const marioDriver = new BrowserActionDriver({
      engine: browserEngine,
      url: arena.marioUrl,
      agentKey: "test-mario",
      profileMode: "ephemeral",
      viewport: { width: 1060, height: 680, dpr: 1 },
    });
    t.after(() => marioDriver.dispose());
    const { session: marioSession, spaceId: marioSpaceId, page: marioPage } = await marioDriver.ensureSession();

    // Real CDP JPEG capture check
    const initialFrame = await marioDriver.captureFrame();
    assert.ok(initialFrame?.jpegBytes && initialFrame.jpegBytes.length > 500, "must capture real CDP JPEG frame");
    assert.equal(initialFrame.jpegBytes[0], 0xff);
    assert.equal(initialFrame.jpegBytes[1], 0xd8);
    assert.ok(marioDriver.capturedFrameCount >= 1);

    // Variable-height jump physics proof: sustained hold reaches STRICTLY higher than short tap!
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
    await marioDriver.executeBatch(
      [
        { kind: "key_hold", keys: ["Space"], holdMs: 28 },
        { kind: "wait", waitMs: 750 },
      ],
      { captureFrameAfter: false },
    );
    const tapMinY = await marioSession.evalJson<number>("window.__minY");
    await marioSession.evalJson("window.__minY = 9999; true;");
    await marioDriver.executeBatch(
      [
        { kind: "key_hold", keys: ["d", "Space"], holdMs: 380 },
        { kind: "wait", waitMs: 750 },
      ],
      { captureFrameAfter: false },
    );
    const holdMinY = await marioSession.evalJson<number>("window.__trackStop = true; window.__minY;");
    assert.ok(
      holdMinY < tapMinY - 25,
      `sustained D+Space hold must jump strictly higher than short tap (holdMinY=${holdMinY}, tapMinY=${tapMinY})`,
    );

    // 4-Key W/A/D/Space combo hold physics verification (proves real variable-height physics & 0 stuck keys)
    await marioSession.evalJson("window.__marioLoadLevel(0)");
    await marioDriver.executeBatch([{ kind: "key_hold", keys: ["d"], holdMs: 220 }], { captureFrameAfter: false });
    const startSt = await marioSession.evalJson<MarioGameState>("window.__marioReadState()");
    await marioDriver.executeBatch(
      [
        { kind: "key_hold", keys: ["d", "w"], holdMs: 260 },
        { kind: "wait", waitMs: 500 },
      ],
      { captureFrameAfter: false },
    );
    const afterDw = await marioSession.evalJson<MarioGameState>("window.__marioReadState()");
    assert.ok(afterDw.player.x > startSt.player.x + 30, "D+W combo must advance right");

    await marioDriver.executeBatch(
      [
        { kind: "key_hold", keys: ["a", "w"], holdMs: 240 },
        { kind: "wait", waitMs: 500 },
      ],
      { captureFrameAfter: false },
    );
    const afterAw = await marioSession.evalJson<MarioGameState>("window.__marioReadState()");
    assert.ok(afterAw.player.x < afterDw.player.x - 20, "A+W combo must move left");

    await marioDriver.executeBatch([{ kind: "key_hold", keys: ["d", "Space"], holdMs: 280 }], { captureFrameAfter: false });
    const afterCombo = await marioSession.evalJson<MarioGameState>("window.__marioReadState()");
    const codes = new Set(afterCombo.telemetry.distinctCodes);
    for (const reqCode of ["KeyW", "KeyA", "KeyD", "Space"]) {
      assert.ok(codes.has(reqCode), `expected real CDP key code ${reqCode} in ${JSON.stringify([...codes])}`);
    }
    assert.ok(afterCombo.telemetry.comboHoldOverlapMs >= 350, "must record real simultaneous combo hold overlap");
    assert.equal(afterCombo.telemetry.heldKeys.length, 0, "must leave 0 stuck keys");

    // Full 3-Level Dual-Layer Planner -> ActionChainExecutor -> BrowserActionDriver run
    const marioPlanner = new MarioTacticalStrategyPlanner();
    let levelsCleared = 0;
    let totalCoinsCollected = 0;
    let totalCoinsPossible = 0;
    let totalComboOverlap = 0;

    for (let lvl = 0; lvl < MARIO_LEVEL_COUNT; lvl += 1) {
      await marioSession.evalJson(`window.__marioLoadLevel(${lvl})`);
      const history: string[] = [];
      let state = await marioSession.evalJson<MarioGameState>("window.__marioReadState()");
      for (let cycle = 0; cycle < MARIO_MAX_CYCLES && state.status !== "cleared"; cycle += 1) {
        const frame = await marioDriver.captureFrame();
        const goal = await marioPlanner.plan({
          state,
          frameJpegBase64: frame?.jpegBytes?.toString("base64"),
          history,
        });
        const runRes = await executeTacticalGoalWithActionChain({
          goal,
          driver: marioDriver,
          target: { mode: "browser", spaceId: marioSpaceId, page: marioPage },
          settleOptions: FAST_SETTLE,
        });
        history.push(`${goal.id}:${runRes.status}`);
        state = await marioSession.evalJson<MarioGameState>("window.__marioReadState()");
      }
      assert.equal(state.status, "cleared", `Mario level ${lvl} (${state.levelName}) must clear via real CDP`);
      assert.equal(state.telemetry.heldKeys.length, 0, `Mario level ${lvl} must finish with 0 stuck keys`);
      levelsCleared += 1;
      totalCoinsCollected += state.coinsCollected;
      totalCoinsPossible += state.coinsTotal;
      totalComboOverlap += state.telemetry.comboHoldOverlapMs;
    }
    assert.equal(levelsCleared, MARIO_LEVEL_COUNT);
    assert.ok(
      totalCoinsCollected / Math.max(1, totalCoinsPossible) >= 0.6,
      `expected >= 60% Mario coin collection rate, got ${totalCoinsCollected}/${totalCoinsPossible}`,
    );
    assert.ok(totalComboOverlap > 1_000, `expected >1000ms cumulative D+Space overlap, got ${totalComboOverlap}ms`);

    // Real CDP Batch Burst Throughput
    await marioSession.evalJson("window.__marioLoadLevel(0)");
    const burstSteps = Array.from({ length: 24 }, (_, i) =>
      i % 2 === 0
        ? { kind: "press" as const, key: "d" }
        : { kind: "mouse_move" as const, point: { x: 220 + i * 8, y: 260 } },
    );
    const burst = await marioDriver.executeBatch(burstSteps, { captureFrameAfter: false });
    assert.equal(burst.ok, true);
    assert.equal(burst.stepsExecuted, 24);
    assert.ok(burst.actionsPerSec > 15, `expected high CDP batch throughput, got ${burst.actionsPerSec}/s`);

    // Mid-Hold AbortSignal Emergency Stop Latency & 0 Stuck Keys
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
    assert.ok(
      typeof abortOutcome.abortLatencyMs === "number" && abortOutcome.abortLatencyMs <= ABORT_LATENCY_CAP_MS,
      `expected abort latency <= ${ABORT_LATENCY_CAP_MS}ms, got ${abortOutcome.abortLatencyMs}ms`,
    );
    const afterAbort = await marioSession.evalJson<MarioGameState>("window.__marioReadState()");
    assert.equal(afterAbort.telemetry.heldKeys.length, 0, "0 stuck keys allowed after mid-hold AbortSignal");

    // --- 4B: Game B (14-Tile Mahjong) in Real Headless Chrome ---
    const mjDriver = new BrowserActionDriver({
      engine: browserEngine,
      url: arena.mahjongUrl,
      agentKey: "test-mahjong",
      profileMode: "ephemeral",
      viewport: { width: 1140, height: 760, dpr: 1 },
    });
    t.after(() => mjDriver.dispose());
    const { session: mjSession, spaceId: mjSpaceId, page: mjPage } = await mjDriver.ensureSession();

    const mjPlanner = new MahjongTacticalStrategyPlanner();
    let handsReduced = 0;
    let handsTenpaiOrWin = 0;
    let totalValidDiscards = 0;
    let totalIllegalActions = 0;

    for (const seed of MAHJONG_BENCH_SEEDS) {
      await mjSession.evalJson(`window.__mahjongStart(${seed})`);
      const history: string[] = [];
      let state = await mjSession.evalJson<MahjongGameState>("window.__mahjongReadState()");
      for (let turn = 0; turn < MAHJONG_MAX_TURNS && state.phase !== "finished"; turn += 1) {
        const frame = await mjDriver.captureFrame();
        const goal = await mjPlanner.plan({
          state,
          frameJpegBase64: frame?.jpegBytes?.toString("base64"),
          history,
        });
        const runRes = await executeTacticalGoalWithActionChain({
          goal,
          driver: mjDriver,
          target: { mode: "browser", spaceId: mjSpaceId, page: mjPage },
          settleOptions: FAST_SETTLE,
        });
        history.push(`${goal.id}:${runRes.status}`);
        state = await mjSession.evalJson<MahjongGameState>("window.__mahjongReadState()");
      }
      assert.equal(state.phase, "finished", `Mahjong seed ${seed} must settle cleanly`);
      if (state.minShanten < state.initialShanten) handsReduced += 1;
      if (state.outcome === "tsumo" || state.outcome === "ron" || state.outcome === "ryuukyoku_tenpai" || state.minShanten <= 0) {
        handsTenpaiOrWin += 1;
      }
      totalValidDiscards += state.telemetry.validDiscards;
      totalIllegalActions += state.telemetry.illegalActions;
    }

    assert.equal(totalIllegalActions, 0, "Mahjong valid discard compliance must be 100%");
    assert.ok(totalValidDiscards >= 30, `expected substantial multi-turn Mahjong discards, got ${totalValidDiscards}`);
    assert.ok(handsReduced / MAHJONG_BENCH_SEEDS.length >= 0.8, "expected >= 80% shanten reduction rate");
    assert.ok(handsTenpaiOrWin / MAHJONG_BENCH_SEEDS.length >= 0.6, "expected >= 60% Tenpai/Win attainment rate");

    // --- 4C: LiveLlmTacticalPlanner Multimodal HTTP Contract + Fallback on Real Chrome ---
    let llmSeenImageUrl = false;
    let llmFailMode = false;
    const llmServer = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        if (llmFailMode) {
          res.writeHead(503, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "temporary_overload" }));
          return;
        }
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          messages?: Array<{ content?: unknown }>;
        };
        const userMsg = body.messages?.[1]?.content;
        if (Array.isArray(userMsg)) {
          llmSeenImageUrl = userMsg.some(
            (part) =>
              part &&
              typeof part === "object" &&
              (part as { type?: string }).type === "image_url" &&
              String((part as { image_url?: { url?: string } }).image_url?.url ?? "").startsWith("data:image/jpeg;base64,"),
          );
        }
        const textPart = Array.isArray(userMsg)
          ? String((userMsg[0] as { text?: string })?.text ?? "")
          : "";
        const allowedMatch = /Allowed action IDs:\s*(\[[^\]]+\])/.exec(textPart);
        const allowed = allowedMatch ? (JSON.parse(allowedMatch[1]!) as string[]) : ["sprint_flagpole"];
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    chosenActionId: allowed[0],
                    objective: "LLM 实时短时规划：执行首选动作",
                    rationale: "Selected directly from live JPEG frame + state",
                  }),
                },
              },
            ],
          }),
        );
      });
    });
    await new Promise<void>((resolve) => llmServer.listen(0, "127.0.0.1", resolve));
    t.after(() => new Promise<void>((resolve) => llmServer.close(() => resolve())));
    const llmPort = (llmServer.address() as AddressInfo).port;

    assert.equal(resolveLiveLlmPlannerConfigFromEnv({}), null);
    const parsedEnvCfg = resolveLiveLlmPlannerConfigFromEnv({
      ACTION_CHAIN_LLM_BASE_URL: `http://127.0.0.1:${llmPort}`,
      ACTION_CHAIN_LLM_API_KEY: "test-ephemeral-token",
      ACTION_CHAIN_LLM_MODEL: "test-multimodal-planner",
    });
    assert.ok(parsedEnvCfg);

    const livePlanner = new LiveLlmTacticalPlanner<MahjongGameState>({
      config: parsedEnvCfg,
      fallback: mjPlanner,
      stateSummarizer: summarizeMahjongStateForPlanner,
    });
    t.after(() => livePlanner.close());

    await mjSession.evalJson("window.__mahjongStart(101)");
    const mjStateLive = await mjSession.evalJson<MahjongGameState>("window.__mahjongReadState()");
    const mjFrameLive = await mjDriver.captureFrame();
    const llmGoal = await livePlanner.plan({
      state: mjStateLive,
      frameJpegBase64: mjFrameLive?.jpegBytes?.toString("base64"),
      history: [],
    });
    assert.equal(llmGoal.plannerSource, "llm");
    assert.equal(llmSeenImageUrl, true, "LiveLlmTacticalPlanner must transmit real CDP JPEG frame to LLM");
    const llmExecRes = await executeTacticalGoalWithActionChain({
      goal: llmGoal,
      driver: mjDriver,
      target: { mode: "browser", spaceId: mjSpaceId, page: mjPage },
      settleOptions: FAST_SETTLE,
    });
    assert.equal(llmExecRes.status, "done");

    // Verify graceful strategy_fallback on HTTP 503
    llmFailMode = true;
    const fallbackGoal = await livePlanner.plan({
      state: mjStateLive,
      frameJpegBase64: mjFrameLive?.jpegBytes?.toString("base64"),
      history: [],
    });
    assert.equal(fallbackGoal.plannerSource, "strategy_fallback");

    // --- 4D: Non-Bypassable Browser Safety Gate via runHostActionChain(mode:"browser") ---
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

    // Verify safe click succeeds while danger button received 0 clicks!
    const statusAfterSafety = await browserEngine.getStatus({ includePreviews: false });
    const safetySpace = statusAfterSafety.spaces.find((s) =>
      s.pages.some((p) => p.url?.includes("/safety")),
    );
    assert.ok(safetySpace, "safety page space must exist");
    const safetySess = browserEngine.getActiveSession(safetySpace.id)!;
    assert.equal(await safetySess.evalJson<number>("window.__dangerClicks"), 0, "0 clicks must reach destructive button");

    let safeDone = false;
    const safeRes = await runHostActionChain(
      {
        goal: "点击安全检查按钮",
        target: { mode: "browser", spaceId: safetySpace.id },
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

    // Focus password field -> unconditional hard pause even in browser mode
    await safetySess.evalJson("document.getElementById('secret-pw').focus(); true;");
    const pwRes = await runHostActionChain(
      {
        goal: "输入内容",
        target: { mode: "browser", spaceId: safetySpace.id },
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
  });
});
