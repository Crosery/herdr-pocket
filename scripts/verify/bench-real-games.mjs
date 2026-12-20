#!/usr/bin/env node
/**
 * Real-Chrome Dual-Layer Decision Benchmark Suite (Zero-Memory-Backdoor Vision/DOM Perception).
 *
 * Strictly separates honest execution & perception benchmarks:
 * - Suite 1A: Mario CDP Physical Execution, Variable-Height Gravity, W/A/D/Space Combo Hold,
 *             Batch Burst Throughput & Mid-Hold AbortSignal Emergency Stop
 * - Suite 1B: Mario Zero-Memory-Backdoor Pure Pixel-Vision Dual-Layer Benchmark
 *             (`captureFrame()` JPEG RGBA decoding ONLY — 0 calls to `window.__marioReadState()` during play!)
 * - Suite 2:  14-Tile Mahjong Pure DOM-Observation Dual-Layer Strategy Benchmark
 *             (`BrowserActionDriver.observe()` DOM/text ONLY — 0 calls to `window.__mahjongReadState()` during play!)
 * - Suite 3:  `OpenCuActionDriver` + Real `ComputerUseEngine` (Hermetic Stdio MCP Harness)
 *
 * Offline CI mode (default, zero paid API keys required):
 *   node scripts/verify/bench-real-games.mjs
 *
 * Live Multimodal LLM Planner mode (mounts real LLM endpoint onto the exact same pipeline):
 *   ACTION_CHAIN_LLM_BASE_URL=https://... ACTION_CHAIN_LLM_API_KEY=... ACTION_CHAIN_LLM_MODEL=... \
 *     node scripts/verify/bench-real-games.mjs --live
 */
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { PassThrough } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

import "./workspace-resolve-hook.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const PROTO_URL = pathToFileURL(path.resolve(REPO_ROOT, "packages/protocol/src/index.ts")).href;
const UPDATE_URL = pathToFileURL(path.resolve(REPO_ROOT, "packages/update/src/index.ts")).href;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@herdr-pocket/protocol") return { url: PROTO_URL, shortCircuit: true };
    if (specifier === "@herdr-pocket/update") return { url: UPDATE_URL, shortCircuit: true };
    return nextResolve(specifier, context);
  },
});

const { AiBrowserEngine } = await import(
  pathToFileURL(path.resolve(REPO_ROOT, "apps/hostd/src/aiBrowserEngine.ts")).href
);
const { ComputerUseEngine } = await import(
  pathToFileURL(path.resolve(REPO_ROOT, "apps/hostd/src/computerUseEngine.ts")).href
);
const { encodeRgbaToPng } = await import(
  pathToFileURL(path.resolve(REPO_ROOT, "apps/hostd/src/visualGrounding.ts")).href
);
const {
  BrowserActionDriver,
  computeTrimmedMad,
  executeTacticalGoalWithActionChain,
  LiveLlmTacticalPlanner,
  OpenCuActionDriver,
  resolveLiveLlmPlannerConfigFromEnv,
  runActionChain,
} = await import(
  pathToFileURL(path.resolve(REPO_ROOT, "apps/hostd/src/actionChain/index.ts")).href
);
const {
  MAHJONG_BENCH_SEEDS,
  MahjongDomTacticalPlanner,
  MARIO_LEVEL_COUNT,
  MarioPixelVisionPlanner,
  parseMahjongStateFromDomObservation,
  perceiveMarioFromJpegBuffer,
  startRealGameArenaServer,
  summarizeMahjongDomStateForPlanner,
  summarizeMarioPixelStateForPlanner,
} = await import(
  pathToFileURL(path.resolve(REPO_ROOT, "apps/hostd/test/helpers/realGameArenas.ts")).href
);

// Centralized benchmark execution bounds (zero scattered magic numbers)
const MARIO_MAX_TACTICAL_CYCLES_PER_LEVEL = 46;
const MAHJONG_MAX_TURNS_PER_HAND = 64;
const BURST_STEP_COUNT = 24;
const ABORT_HOLD_DURATION_MS = 1_200;
const ABORT_TRIGGER_DELAY_MS = 95;
const ABORT_LATENCY_BUDGET_MS = 250;
const FAST_GAME_SETTLE = { onsetCapMs: 25, quiescenceCapMs: 45, pollIntervalMs: 8 };
const OPENCU_SOLID_IMG_W = 320;
const OPENCU_SOLID_IMG_H = 180;
const GAME_SAFETY_POLICY = { requireWindowFocusMatch: false, mouseWinsAbort: false };

function percentile(values, p) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(2));
}

function makeSolidPngBase64(width, height, rgb) {
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i += 1) {
    rgba[i * 4] = rgb[0];
    rgba[i * 4 + 1] = rgb[1];
    rgba[i * 4 + 2] = rgb[2];
    rgba[i * 4 + 3] = 255;
  }
  return encodeRgbaToPng(rgba, width, height).toString("base64");
}

function createHermeticStdioOpenCuHarness() {
  const toolCalls = [];
  let bgColor = [28, 42, 68];
  let clickedOnce = false;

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
      stdin.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        const lines = buf.split("\n");
        buf = lines.pop() ?? "";
        for (const raw of lines) {
          if (!raw.trim()) continue;
          const req = JSON.parse(raw);
          if (req.id === undefined) continue;
          const reply = (result) => {
            if (!stdout.writableEnded) {
              stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result }) + "\n");
            }
          };
          if (req.method !== "tools/call") {
            reply({});
            continue;
          }
          const call = req.params;
          toolCalls.push(call);
          if (call.name === "get_app_state") {
            const includeShot = call.arguments?.includeScreenshot === true;
            const imgB64 = includeShot
              ? makeSolidPngBase64(OPENCU_SOLID_IMG_W, OPENCU_SOLID_IMG_H, bgColor)
              : undefined;
            reply({
              content: [
                {
                  type: "text",
                  text: `App: StudioBench\nWindow: "Control Deck"\nStatus: ${clickedOnce ? "APPLIED" : "READY"}`,
                },
                ...(imgB64 ? [{ type: "image", data: imgB64, mimeType: "image/png" }] : []),
              ],
              _meta: {
                "opencu/app": { name: "StudioBench", pid: 4321 },
                "opencu/window": { id: 8801, title: "Control Deck", x: -1920, y: -120, width: 1280, height: 720 },
                "opencu/screenshot": { width: OPENCU_SOLID_IMG_W, height: OPENCU_SOLID_IMG_H, scale: 2 },
                "opencu/elements": [
                  {
                    id: "btn_apply_batch",
                    role: "AXButton",
                    label: "Apply Batch",
                    bounds: { x: -1620, y: 120, width: 120, height: 36 },
                    enabled: true,
                    actions: ["AXPress"],
                  },
                ],
              },
            });
            continue;
          }
          if (call.name === "click" || call.name === "run_actions") {
            clickedOnce = true;
            bgColor = [220, 96, 54];
            // Deliberately omit inline screenshot so OpenCuActionDriver MUST proactively pull a fresh frame!
            reply({ content: [{ type: "text", text: `${call.name} ok` }] });
            continue;
          }
          reply({ content: [{ type: "text", text: `${call.name} ok` }] });
        }
      });
      stdin.on("finish", () => {
        stdout.end();
        child.emit("exit", 0);
      });
      return child;
    },
  });

  return { engine, toolCalls };
}

export async function runRealGamesBenchmark(opts = {}) {
  const useLiveLlm = opts.live === true;
  const llmConfig = useLiveLlm ? resolveLiveLlmPlannerConfigFromEnv(process.env) : null;
  if (useLiveLlm && !llmConfig) {
    throw new Error(
      "--live requires ACTION_CHAIN_LLM_BASE_URL + ACTION_CHAIN_LLM_API_KEY (or OPENAI_BASE_URL + OPENAI_API_KEY)",
    );
  }

  const profileDir = mkdtempSync(path.join(tmpdir(), "hp-bench-real-games-"));
  const arena = await startRealGameArenaServer();
  const browserEngine = new AiBrowserEngine({ profileRoot: profileDir });

  try {
    // =========================================================================
    // SUITE 1A: Mario CDP Physical Execution, Variable-Height Gravity, W/A/D/Space & Abort
    // =========================================================================
    const marioDriver = new BrowserActionDriver({
      engine: browserEngine,
      url: arena.marioUrl,
      agentKey: "bench-mario",
      profileMode: "ephemeral",
      viewport: { width: 1060, height: 680, dpr: 1 },
    });
    const { session: marioSession, spaceId: marioSpaceId, page: marioPage } = await marioDriver.ensureSession();

    // Locate `<canvas>` bounding rect once via real DOM observation (no JS memory backdoor)
    const initialMarioObs = await marioDriver.observe({ includeVisual: true });
    const canvasNode = initialMarioObs.axRoots.find((n) => n.role === "canvas");
    assert.ok(canvasNode, "Mario canvas element must be discoverable via BrowserActionDriver.observe()");
    const canvasRect = canvasNode.bounds;

    // 1A-1: 4-Key W/A/D/Space combo hold physics fidelity
    await marioSession.evalJson("window.__marioLoadLevel(0)");
    await marioDriver.executeBatch([{ kind: "key_hold", keys: ["d"], holdMs: 220 }], { captureFrameAfter: false });
    const beforeWad = await marioSession.evalJson("window.__marioReadState()");
    await marioDriver.executeBatch(
      [
        { kind: "key_hold", keys: ["d", "w"], holdMs: 260 },
        { kind: "wait", waitMs: 520 },
      ],
      { captureFrameAfter: false },
    );
    const afterDw = await marioSession.evalJson("window.__marioReadState()");
    await marioDriver.executeBatch(
      [
        { kind: "key_hold", keys: ["a", "w"], holdMs: 240 },
        { kind: "wait", waitMs: 520 },
      ],
      { captureFrameAfter: false },
    );
    const afterAw = await marioSession.evalJson("window.__marioReadState()");
    await marioDriver.executeBatch([{ kind: "key_hold", keys: ["d", "Space"], holdMs: 260 }], { captureFrameAfter: false });
    const afterSpaceCombo = await marioSession.evalJson("window.__marioReadState()");
    const wadCodes = new Set(afterSpaceCombo.telemetry.distinctCodes);
    const wadSpaceAllVerified =
      wadCodes.has("KeyW") &&
      wadCodes.has("KeyA") &&
      wadCodes.has("KeyD") &&
      wadCodes.has("Space") &&
      afterDw.player.x > beforeWad.player.x + 30 &&
      afterAw.player.x < afterDw.player.x - 20 &&
      afterSpaceCombo.telemetry.comboHoldOverlapMs >= 350 &&
      afterSpaceCombo.telemetry.heldKeys.length === 0;

    // 1A-2: CDP Batch Burst Throughput
    await marioSession.evalJson("window.__marioLoadLevel(0)");
    const burstSteps = [];
    for (let i = 0; i < BURST_STEP_COUNT; i += 1) {
      burstSteps.push(
        i % 3 === 0
          ? { kind: "press", key: "d" }
          : i % 3 === 1
            ? { kind: "press", key: "a" }
            : { kind: "mouse_move", point: { x: 240 + (i * 12) % 300, y: 260 } },
      );
    }
    const burstRes = await marioDriver.executeBatch(burstSteps, { captureFrameAfter: false });

    // 1A-3: Mid-Hold AbortSignal Emergency Stop
    await marioSession.evalJson("window.__marioLoadLevel(0)");
    const abortCtrl = new AbortController();
    const abortTimer = setTimeout(() => abortCtrl.abort("bench_emergency_stop"), ABORT_TRIGGER_DELAY_MS);
    const abortRes = await marioDriver.executeBatch(
      [
        { kind: "key_hold", keys: ["d", "Space"], holdMs: ABORT_HOLD_DURATION_MS },
        { kind: "key_hold", keys: ["d"], holdMs: 400 },
      ],
      { signal: abortCtrl.signal, captureFrameAfter: false },
    );
    clearTimeout(abortTimer);
    const afterAbortMario = await marioSession.evalJson("window.__marioReadState()");

    // =========================================================================
    // SUITE 1B: Mario Zero-Memory-Backdoor Pure Pixel-Vision Dual-Layer Benchmark
    //           (0 calls to window.__marioReadState() during gameplay!)
    // =========================================================================
    const baseMarioPlanner = new MarioPixelVisionPlanner();
    const marioPlanner = llmConfig
      ? new LiveLlmTacticalPlanner({
          config: llmConfig,
          fallback: baseMarioPlanner,
          stateSummarizer: summarizeMarioPixelStateForPlanner,
        })
      : baseMarioPlanner;

    const marioLevels = [];
    const marioFrameLatenciesMs = [];
    const marioStepLatenciesMs = [];
    let totalMarioComboOverlapMs = 0;
    let totalMarioAutoRepeats = 0;
    let totalMarioBackdoorReadsDuringPlay = 0;

    for (let lvl = 0; lvl < MARIO_LEVEL_COUNT; lvl += 1) {
      await marioSession.evalJson(`window.__marioLoadLevel(${lvl})`);
      const lvlStart = performance.now();
      const history = [];
      let cycles = 0;
      let chainSteps = 0;
      let perceivedCleared = false;

      while (!perceivedCleared && cycles < MARIO_MAX_TACTICAL_CYCLES_PER_LEVEL) {
        cycles += 1;
        const f0 = performance.now();
        const frame = await marioDriver.captureFrame();
        const perceived = perceiveMarioFromJpegBuffer({
          jpegBytes: frame.jpegBytes,
          canvasRect,
          contentScale: frame.geometry.contentScale,
        });
        marioFrameLatenciesMs.push(performance.now() - f0);
        if (perceived.cleared) {
          perceivedCleared = true;
          break;
        }
        const s0 = performance.now();
        const goal = await marioPlanner.plan({
          state: perceived,
          frameJpegBase64: frame.jpegBytes.toString("base64"),
          history,
        });
        const runRes = await executeTacticalGoalWithActionChain({
          goal,
          driver: marioDriver,
          target: { mode: "browser", spaceId: marioSpaceId, page: marioPage },
          safetyPolicy: GAME_SAFETY_POLICY,
          settleOptions: FAST_GAME_SETTLE,
        });
        marioStepLatenciesMs.push(performance.now() - s0);
        chainSteps += runRes.metrics.executedActions + runRes.metrics.microBatchSubStepsExecuted;
        history.push(`${goal.id}:${runRes.status}`);
      }

      const elapsedMs = Math.round(performance.now() - lvlStart);
      // External post-hoc grader reads state ONCE AFTER play finishes and verifies 0 reads occurred during play!
      const graded = await marioSession.evalJson("window.__marioReadState()");
      const readsDuringPlay = Math.max(0, graded.telemetry.readStateCalls - 1);
      totalMarioBackdoorReadsDuringPlay += readsDuringPlay;
      totalMarioComboOverlapMs += graded.telemetry.comboHoldOverlapMs;
      totalMarioAutoRepeats += graded.telemetry.autoRepeatCount;

      marioLevels.push({
        levelIndex: lvl,
        levelName: graded.levelName,
        cleared: graded.status === "cleared",
        coinsCollected: graded.coinsCollected,
        coinsTotal: graded.coinsTotal,
        enemiesStomped: graded.enemiesStomped,
        deaths: graded.deaths,
        score: graded.score,
        cycles,
        chainSteps,
        comboHoldOverlapMs: graded.telemetry.comboHoldOverlapMs,
        autoRepeatCount: graded.telemetry.autoRepeatCount,
        stuckKeys: graded.telemetry.heldKeys.length,
        backdoorReadsDuringPlay: readsDuringPlay,
        elapsedMs,
      });
    }

    marioPlanner.close?.();
    await marioDriver.close();

    const marioClearedCount = marioLevels.filter((l) => l.cleared).length;
    const marioCoinsCollected = marioLevels.reduce((s, l) => s + l.coinsCollected, 0);
    const marioCoinsTotal = marioLevels.reduce((s, l) => s + l.coinsTotal, 0);
    const marioSummary = {
      perceptionMode: "pure-pixel-vision-jpeg (0 JS memory backdoor calls)",
      backdoorReadsDuringPlay: totalMarioBackdoorReadsDuringPlay,
      levelsCleared: marioClearedCount,
      levelsTotal: marioLevels.length,
      clearRatePct: Number(((marioClearedCount / marioLevels.length) * 100).toFixed(1)),
      coinsCollected: marioCoinsCollected,
      coinsTotal: marioCoinsTotal,
      coinRatePct: Number(((marioCoinsCollected / Math.max(1, marioCoinsTotal)) * 100).toFixed(1)),
      batchThroughputActionsPerSec: burstRes.actionsPerSec,
      batchStepsExecuted: burstRes.stepsExecuted,
      batchElapsedMs: burstRes.elapsedMs,
      comboHoldOverlapMs: totalMarioComboOverlapMs,
      autoRepeatCount: totalMarioAutoRepeats,
      wadSpaceComboVerified: wadSpaceAllVerified,
      wadSpaceDistinctCodes: [...wadCodes].sort(),
      abortLatencyMs: abortRes.abortLatencyMs ?? -1,
      abortStoppedCleanly: abortRes.aborted === true && afterAbortMario.telemetry.heldKeys.length === 0,
      abortStuckKeys: afterAbortMario.telemetry.heldKeys.length,
      frameLatencyP50Ms: percentile(marioFrameLatenciesMs, 50),
      frameLatencyP95Ms: percentile(marioFrameLatenciesMs, 95),
      stepLatencyP50Ms: percentile(marioStepLatenciesMs, 50),
      stepLatencyP95Ms: percentile(marioStepLatenciesMs, 95),
      levels: marioLevels,
    };

    // =========================================================================
    // SUITE 2: 14-Tile Mahjong Pure DOM-Observation Dual-Layer Strategy Benchmark
    //          (0 calls to window.__mahjongReadState() during gameplay!)
    // =========================================================================
    const mjDriver = new BrowserActionDriver({
      engine: browserEngine,
      url: arena.mahjongUrl,
      agentKey: "bench-mahjong",
      profileMode: "ephemeral",
      viewport: { width: 1140, height: 760, dpr: 1 },
    });
    const { session: mjSession, spaceId: mjSpaceId, page: mjPage } = await mjDriver.ensureSession();

    const baseMjPlanner = new MahjongDomTacticalPlanner();
    const mjPlanner = llmConfig
      ? new LiveLlmTacticalPlanner({
          config: llmConfig,
          fallback: baseMjPlanner,
          stateSummarizer: summarizeMahjongDomStateForPlanner,
        })
      : baseMjPlanner;

    const mahjongHands = [];
    const mjObserveLatenciesMs = [];
    const mjStepLatenciesMs = [];
    let totalMjBackdoorReadsDuringPlay = 0;

    for (const seed of MAHJONG_BENCH_SEEDS) {
      await mjSession.evalJson(`window.__mahjongStart(${seed})`);
      const handStart = performance.now();
      const history = [];
      let decisions = 0;
      let totalExecutorSteps = 0;

      while (decisions < MAHJONG_MAX_TURNS_PER_HAND) {
        const o0 = performance.now();
        const obs = await mjDriver.observe({ includeVisual: true });
        const perceived = parseMahjongStateFromDomObservation(obs);
        mjObserveLatenciesMs.push(performance.now() - o0);
        if (perceived.phase === "finished" || perceived.outcome !== "playing") {
          break;
        }
        decisions += 1;
        const s0 = performance.now();
        const goal = await mjPlanner.plan({
          state: perceived,
          frameJpegBase64: obs.latestFrame?.jpegBytes?.toString("base64"),
          history,
        });
        const runRes = await executeTacticalGoalWithActionChain({
          goal,
          driver: mjDriver,
          target: { mode: "browser", spaceId: mjSpaceId, page: mjPage },
          safetyPolicy: GAME_SAFETY_POLICY,
          settleOptions: FAST_GAME_SETTLE,
        });
        mjStepLatenciesMs.push(performance.now() - s0);
        totalExecutorSteps += runRes.stepsExecuted;
        history.push(`${goal.id}:${runRes.status}`);
      }

      const elapsedMs = Math.round(performance.now() - handStart);
      // External post-hoc grader reads state ONCE AFTER settlement and verifies 0 reads during play!
      const graded = await mjSession.evalJson("window.__mahjongReadState()");
      const readsDuringPlay = Math.max(0, graded.telemetry.readStateCalls - 1);
      totalMjBackdoorReadsDuringPlay += readsDuringPlay;

      const shantenReduced = graded.minShanten < graded.initialShanten;
      const shantenDrop = Math.max(0, graded.initialShanten - graded.minShanten);
      const isWin = graded.outcome === "tsumo" || graded.outcome === "ron";
      const reachedTenpaiOrWin = isWin || graded.outcome === "ryuukyoku_tenpai" || graded.minShanten <= 0;

      mahjongHands.push({
        seed,
        outcome: graded.outcome,
        yaku: graded.yaku,
        score: graded.score,
        initialShanten: graded.initialShanten,
        minShanten: graded.minShanten,
        shantenDrop,
        shantenReduced,
        isWin,
        reachedTenpaiOrWin,
        decisions,
        totalExecutorSteps,
        avgStepsPerTurn: Number((totalExecutorSteps / Math.max(1, decisions)).toFixed(2)),
        avgTurnMs: Number((elapsedMs / Math.max(1, decisions)).toFixed(1)),
        validDiscards: graded.telemetry.validDiscards,
        illegalActions: graded.telemetry.illegalActions,
        ponCount: graded.telemetry.ponCount,
        kanCount: graded.telemetry.kanCount,
        tsumoCount: graded.telemetry.tsumoCount,
        ronCount: graded.telemetry.ronCount,
        backdoorReadsDuringPlay: readsDuringPlay,
        elapsedMs,
      });
    }

    mjPlanner.close?.();
    await mjDriver.close();

    const mjHandsCount = mahjongHands.length;
    const mjReducedHands = mahjongHands.filter((h) => h.shantenReduced).length;
    const mjWins = mahjongHands.filter((h) => h.isWin).length;
    const mjTenpaiOrWins = mahjongHands.filter((h) => h.reachedTenpaiOrWin).length;
    const mjValidDiscards = mahjongHands.reduce((s, h) => s + h.validDiscards, 0);
    const mjIllegalActions = mahjongHands.reduce((s, h) => s + h.illegalActions, 0);
    const mjTotalDecisions = mahjongHands.reduce((s, h) => s + h.decisions, 0);
    const mjTotalExecSteps = mahjongHands.reduce((s, h) => s + h.totalExecutorSteps, 0);
    const mjTotalElapsed = mahjongHands.reduce((s, h) => s + h.elapsedMs, 0);
    const mjAvgShantenDrop = Number(
      (mahjongHands.reduce((s, h) => s + h.shantenDrop, 0) / Math.max(1, mjHandsCount)).toFixed(2),
    );

    const mahjongSummary = {
      perceptionMode: "pure-dom-observe (0 JS memory backdoor calls)",
      backdoorReadsDuringPlay: totalMjBackdoorReadsDuringPlay,
      handsPlayed: mjHandsCount,
      wins: mjWins,
      tenpaiOrWinCount: mjTenpaiOrWins,
      winRatePct: Number(((mjWins / mjHandsCount) * 100).toFixed(1)),
      tenpaiOrWinRatePct: Number(((mjTenpaiOrWins / mjHandsCount) * 100).toFixed(1)),
      shantenReducedHands: mjReducedHands,
      shantenReductionRatePct: Number(((mjReducedHands / mjHandsCount) * 100).toFixed(1)),
      avgShantenDrop: mjAvgShantenDrop,
      validDiscards: mjValidDiscards,
      illegalActions: mjIllegalActions,
      legalDiscardCompliancePct: Number(
        ((mjValidDiscards / Math.max(1, mjValidDiscards + mjIllegalActions)) * 100).toFixed(1),
      ),
      avgDecisionStepsPerTurn: Number((mjTotalExecSteps / Math.max(1, mjTotalDecisions)).toFixed(2)),
      avgTurnMs: Number((mjTotalElapsed / Math.max(1, mjTotalDecisions)).toFixed(1)),
      frameLatencyP50Ms: percentile(mjObserveLatenciesMs, 50),
      frameLatencyP95Ms: percentile(mjObserveLatenciesMs, 95),
      stepLatencyP50Ms: percentile(mjStepLatenciesMs, 50),
      stepLatencyP95Ms: percentile(mjStepLatenciesMs, 95),
      totalCalls: {
        pon: mahjongHands.reduce((s, h) => s + h.ponCount, 0),
        kan: mahjongHands.reduce((s, h) => s + h.kanCount, 0),
        tsumo: mahjongHands.reduce((s, h) => s + h.tsumoCount, 0),
        ron: mahjongHands.reduce((s, h) => s + h.ronCount, 0),
      },
      hands: mahjongHands,
    };

    // =========================================================================
    // SUITE 3: OpenCuActionDriver + Real ComputerUseEngine (Hermetic Stdio MCP Harness)
    // =========================================================================
    const cuHarness = createHermeticStdioOpenCuHarness();
    let opencuSummary;
    try {
      const userSessionBefore = await cuHarness.engine.act({
        agentKey: "__assistant__",
        tool: "get_app_state",
        args: { app: "StudioBench", includeScreenshot: true },
      });
      assert.equal(userSessionBefore.ok, true);

      const cuDriver = new OpenCuActionDriver({
        cuEngine: cuHarness.engine,
        appName: "StudioBench",
        coordSpace: "global_logical",
      });

      const cuFrameLatenciesMs = [];
      const cuStepLatenciesMs = [];

      const fStart = performance.now();
      const obs1 = await cuDriver.observe();
      cuFrameLatenciesMs.push(performance.now() - fStart);
      const seqBeforeClick = cuDriver.frameSlot.sequence;
      const frameBefore = obs1.latestFrame;
      assert.ok(frameBefore, "OpenCuActionDriver.observe() must populate LatestFrameSlot");

      const mappedCenter = cuDriver.mapImagePixelToLogical(OPENCU_SOLID_IMG_W / 2, OPENCU_SOLID_IMG_H / 2);
      const expectedCenterX = -1920 + 1280 / 2;
      const expectedCenterY = -120 + 720 / 2;
      const coordErrPt = Math.hypot(mappedCenter.x - expectedCenterX, mappedCenter.y - expectedCenterY);

      let execTurn = 0;
      const sStart = performance.now();
      const cuRunRes = await runActionChain(
        {
          goal: "点击 Apply Batch 并输入中文确认",
          target: { mode: "desktop", appName: "StudioBench" },
          actions: [
            {
              id: "apply_and_confirm",
              kind: "batch",
              label: "点击并输入中文",
              targetMode: "ax_ref",
              microBatch: [
                { kind: "opencu_click" },
                { kind: "opencu_type", text: "已完成双驱动验收" },
                { kind: "opencu_key", key: "Return" },
              ],
            },
          ],
          budgets: { maxSteps: 3 },
        },
        {
          driver: cuDriver,
          settleOptions: { onsetCapMs: 5, quiescenceCapMs: 10, pollIntervalMs: 1 },
          mockPolicy: (req) => {
            execTurn += 1;
            const done = execTurn >= 2;
            const cand = req.candidates[0];
            return {
              doneNoul: done ? 0.98 : 0.03,
              doneConfidence: 0.96,
              riskGate: 0.01,
              action: {
                choice: "apply_and_confirm",
                top1Prob: 0.96,
                top2Prob: 0.02,
                margin: 0.94,
                confidence: 0.96,
                noneProbability: 0.01,
                probabilities: { apply_and_confirm: 0.96 },
              },
              target: {
                choice: cand?.ref ?? "none",
                top1Prob: 0.95,
                top2Prob: 0.02,
                margin: 0.93,
                confidence: 0.95,
                noneProbability: 0.01,
                probabilities: { [cand?.ref ?? "none"]: 0.95 },
              },
              apiMs: 0.1,
              model: "bench-opencu",
            };
          },
        },
      );
      cuStepLatenciesMs.push(performance.now() - sStart);

      const frameAfter = cuDriver.frameSlot.peek();
      const postClickMad =
        frameBefore && frameAfter
          ? Number(computeTrimmedMad(frameBefore.thumb64x40, frameAfter.thumb64x40).toFixed(4))
          : 0;
      const postClickFramePulled = cuDriver.postActionFramePulls > 0 && cuDriver.frameSlot.sequence > seqBeforeClick;
      await cuDriver.close();

      // Emergency-stop isolation check
      const abortDriver = new OpenCuActionDriver({
        cuEngine: cuHarness.engine,
        appName: "StudioBench",
      });
      await abortDriver.observe();
      const abortAc = new AbortController();
      setTimeout(() => abortAc.abort("user_abort_chain"), 25);
      const abortedBatch = await abortDriver.executeBatch(
        [
          { kind: "opencu_click", point: { x: -1560, y: 138 } },
          { kind: "wait", waitMs: 300 },
          { kind: "opencu_key", key: "Escape" },
        ],
        { signal: abortAc.signal },
      );
      await abortDriver.close();

      const userSessionAfter = await cuHarness.engine.act({
        agentKey: "__assistant__",
        tool: "get_app_state",
        args: { app: "StudioBench", includeScreenshot: true },
      });

      const runActionsCall = cuHarness.toolCalls.find((c) => c.name === "run_actions");
      opencuSummary = {
        harnessMode: "hermetic stdio MCP harness (real ComputerUseEngine JSON-RPC 2.0)",
        chainStatus: cuRunRes.status,
        usedRunActionsBatch: Boolean(runActionsCall),
        cjkUsedPasteFormatText: Boolean(
          runActionsCall?.arguments?.actions?.some((a) => a.method === "paste" && a.format === "text"),
        ),
        postClickFramePulled,
        postActionFramePulls: cuDriver.postActionFramePulls,
        postClickFrameDiffMad: postClickMad,
        coordMappingErrorPt: Number(coordErrPt.toFixed(4)),
        abortStoppedMidBatch: abortedBatch.aborted === true && abortedBatch.stepsExecuted < 3,
        userSessionUnpoisonedAfterAbort:
          userSessionAfter.ok === true && userSessionAfter.ownership === "agentWorking",
        frameLatencyP50Ms: percentile(cuFrameLatenciesMs, 50),
        frameLatencyP95Ms: percentile(cuFrameLatenciesMs, 95),
        stepLatencyP50Ms: percentile(cuStepLatenciesMs, 50),
        stepLatencyP95Ms: percentile(cuStepLatenciesMs, 95),
      };
    } finally {
      await cuHarness.engine.shutdown();
    }

    // Verify ZERO leaked ephemeral Chrome spaces after closing drivers
    const finalBrowserStatus = await browserEngine.getStatus({ includePreviews: false });
    const leakedSpaces = finalBrowserStatus.spaces.length;

    const gates = {
      zeroMemoryBackdoorPass:
        marioSummary.backdoorReadsDuringPlay === 0 && mahjongSummary.backdoorReadsDuringPlay === 0,
      zeroEphemeralSpaceLeakPass: leakedSpaces === 0,
      marioClearRatePass: marioSummary.clearRatePct === 100,
      marioCoinRatePass: marioSummary.coinRatePct >= 60,
      marioComboHoldPass:
        marioSummary.comboHoldOverlapMs > 300 &&
        marioSummary.wadSpaceComboVerified === true &&
        marioSummary.abortStuckKeys === 0,
      marioAbortLatencyPass:
        marioSummary.abortStoppedCleanly && marioSummary.abortLatencyMs <= ABORT_LATENCY_BUDGET_MS,
      mahjongCompliancePass: mahjongSummary.legalDiscardCompliancePct === 100,
      mahjongShantenReductionPass: mahjongSummary.shantenReductionRatePct >= 80,
      mahjongTenpaiOrWinPass: mahjongSummary.tenpaiOrWinRatePct >= 60,
      opencuEndToEndPass:
        opencuSummary.chainStatus === "done" &&
        opencuSummary.usedRunActionsBatch &&
        opencuSummary.cjkUsedPasteFormatText &&
        opencuSummary.postClickFramePulled &&
        opencuSummary.postClickFrameDiffMad > 0.05 &&
        opencuSummary.coordMappingErrorPt < 0.5 &&
        opencuSummary.abortStoppedMidBatch &&
        opencuSummary.userSessionUnpoisonedAfterAbort,
    };

    const allPassed = Object.values(gates).every(Boolean);
    return {
      mode: llmConfig ? `live-llm (${llmConfig.model})` : "offline-deterministic-strategy",
      passed: allPassed,
      leakedEphemeralSpaces: leakedSpaces,
      gates,
      mario: marioSummary,
      mahjong: mahjongSummary,
      opencu: opencuSummary,
    };
  } finally {
    try {
      await Promise.resolve(browserEngine.shutdown());
    } catch {
      // ignore
    }
    await arena.close();
    try {
      rmSync(profileDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch {
      // Chrome profile lockfiles may settle briefly on shutdown
    }
  }
}

const isDirect = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirect) {
  const { values } = parseArgs({
    options: {
      live: { type: "boolean", default: false },
      json: { type: "string" },
    },
  });

  const report = await runRealGamesBenchmark({ live: values.live });

  console.log("\n=== Wave 2 Real-Chrome Dual-Layer Game & Action-Chain Benchmark ===");
  console.log(`Planner Mode: ${report.mode} | Leaked Ephemeral Spaces: ${report.leakedEphemeralSpaces}`);

  console.log("\n--- Suite 1A: Mario CDP Physical Execution, W/A/D/Space Holds & Emergency Stop ---");
  console.log(
    `CDP Executor: Burst=${report.mario.batchThroughputActionsPerSec} actions/sec (${report.mario.batchStepsExecuted} steps/${report.mario.batchElapsedMs}ms), ` +
      `W/A/D/Space=${report.mario.wadSpaceComboVerified ? "PASS" : "FAIL"} (${report.mario.wadSpaceDistinctCodes.join(",")}), ` +
      `AbortLatency=${report.mario.abortLatencyMs}ms (stuckKeys=${report.mario.abortStuckKeys})`,
  );

  console.log(`\n--- Suite 1B: Mario Dual-Layer Decision (${report.mario.perceptionMode}) ---`);
  console.log("| Level | Cleared | Coins | Stomps | Deaths | Cycles | Combo Hold (ms) | Backdoor Reads | Stuck Keys | Time (ms) |");
  console.log("|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|");
  for (const l of report.mario.levels) {
    console.log(
      `| ${l.levelName} | ${l.cleared ? "PASS" : "FAIL"} | ${l.coinsCollected}/${l.coinsTotal} | ${l.enemiesStomped} | ${l.deaths} | ${l.cycles} | ${l.comboHoldOverlapMs} | ${l.backdoorReadsDuringPlay} | ${l.stuckKeys} | ${l.elapsedMs} |`,
    );
  }
  console.log(
    `Mario Summary: Clear=${report.mario.levelsCleared}/${report.mario.levelsTotal} (${report.mario.clearRatePct}%), ` +
      `Coins=${report.mario.coinsCollected}/${report.mario.coinsTotal} (${report.mario.coinRatePct}%), ` +
      `Frame p50/p95=${report.mario.frameLatencyP50Ms}/${report.mario.frameLatencyP95Ms}ms, ` +
      `Step p50/p95=${report.mario.stepLatencyP50Ms}/${report.mario.stepLatencyP95Ms}ms`,
  );

  console.log(`\n--- Suite 2: 14-Tile Mahjong Dual-Layer Strategy (${report.mahjong.perceptionMode}) ---`);
  console.log("| Seed | Outcome | Initial->Min Shanten | Decisions | Steps/Turn | Avg Turn (ms) | Valid/Illegal | Pon/Kan/Win | Backdoor Reads | Score |");
  console.log("|---:|---|---|---:|---:|---:|---|---|---:|---:|");
  for (const h of report.mahjong.hands) {
    console.log(
      `| ${h.seed} | ${h.outcome} | ${h.initialShanten} -> ${h.minShanten} | ${h.decisions} | ${h.avgStepsPerTurn} | ${h.avgTurnMs} | ${h.validDiscards}/${h.illegalActions} | ${h.ponCount}/${h.kanCount}/${h.tsumoCount + h.ronCount} | ${h.backdoorReadsDuringPlay} | ${h.score} |`,
    );
  }
  console.log(
    `Mahjong Summary: ShantenReduction=${report.mahjong.shantenReducedHands}/${report.mahjong.handsPlayed} (${report.mahjong.shantenReductionRatePct}%, avgDrop=${report.mahjong.avgShantenDrop}), ` +
      `LegalCompliance=${report.mahjong.legalDiscardCompliancePct}% (${report.mahjong.validDiscards} valid / ${report.mahjong.illegalActions} illegal), ` +
      `Win=${report.mahjong.wins}/${report.mahjong.handsPlayed} (${report.mahjong.winRatePct}%), ` +
      `TenpaiOrWin=${report.mahjong.tenpaiOrWinCount}/${report.mahjong.handsPlayed} (${report.mahjong.tenpaiOrWinRatePct}%), ` +
      `Frame/Obs p50/p95=${report.mahjong.frameLatencyP50Ms}/${report.mahjong.frameLatencyP95Ms}ms, ` +
      `Step p50/p95=${report.mahjong.stepLatencyP50Ms}/${report.mahjong.stepLatencyP95Ms}ms`,
  );

  console.log(`\n--- Suite 3: OpenCuActionDriver + Real ComputerUseEngine (${report.opencu.harnessMode}) ---`);
  console.log(
    `OpenCU Summary: status=${report.opencu.chainStatus}, run_actions=${report.opencu.usedRunActionsBatch}, ` +
      `cjkPaste=${report.opencu.cjkUsedPasteFormatText}, postClickFramePull=${report.opencu.postClickFramePulled} (pulls=${report.opencu.postActionFramePulls}, MAD=${report.opencu.postClickFrameDiffMad}), ` +
      `coordErr=${report.opencu.coordMappingErrorPt}pt, abortIsolated=${report.opencu.abortStoppedMidBatch}, userSessionUnpoisoned=${report.opencu.userSessionUnpoisonedAfterAbort}, ` +
      `Frame p50/p95=${report.opencu.frameLatencyP50Ms}/${report.opencu.frameLatencyP95Ms}ms, Step p50/p95=${report.opencu.stepLatencyP50Ms}/${report.opencu.stepLatencyP95Ms}ms`,
  );

  console.log("\n--- Quality Gates ---");
  for (const [k, v] of Object.entries(report.gates)) {
    console.log(`[${v ? "PASS" : "FAIL"}] ${k}`);
  }

  if (values.json) {
    const outPath = path.resolve(REPO_ROOT, values.json);
    mkdirSync(path.dirname(outPath), { recursive: true });
    writeFileSync(outPath, JSON.stringify(report, null, 2));
    console.log(`JSON report written to ${outPath}`);
  }

  if (!report.passed) {
    process.exit(1);
  }
}
