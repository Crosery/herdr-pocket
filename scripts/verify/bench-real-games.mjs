#!/usr/bin/env node
/**
 * Real-Chrome Dual-Layer Decision Benchmark Suite (Mario Platformer + 14-Tile Mahjong + OpenCU Driver).
 *
 * ZERO SimDriver stubs — runs 100% real playable HTML5 Canvas/DOM games inside real headless Chromium
 * driven via `DualLayerPlanner -> runActionChain (executor.ts) -> BrowserActionDriver -> AiBrowserEngine -> CDP`,
 * plus real `OpenCuActionDriver -> ComputerUseEngine (MCP JSON-RPC 2.0 stdio)` end-to-end verification.
 *
 * Offline CI mode (default, zero paid API keys required):
 *   node scripts/verify/bench-real-games.mjs
 *
 * Live Multimodal LLM Planner mode (mounts real LLM endpoint onto the exact same pipeline):
 *   ACTION_CHAIN_LLM_BASE_URL=https://... ACTION_CHAIN_LLM_API_KEY=... ACTION_CHAIN_LLM_MODEL=... \
 *     node scripts/verify/bench-real-games.mjs --live
 *
 * Optional JSON export:
 *   node scripts/verify/bench-real-games.mjs --json dist/benchmarks/real-games.json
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
  MahjongTacticalStrategyPlanner,
  MARIO_LEVEL_COUNT,
  MarioTacticalStrategyPlanner,
  startRealGameArenaServer,
  summarizeMahjongStateForPlanner,
  summarizeMarioStateForPlanner,
} = await import(
  pathToFileURL(path.resolve(REPO_ROOT, "apps/hostd/test/helpers/realGameArenas.ts")).href
);

// Centralized benchmark execution bounds (zero scattered magic numbers)
const MARIO_MAX_TACTICAL_CYCLES_PER_LEVEL = 42;
const MAHJONG_MAX_TURNS_PER_HAND = 64;
const BURST_STEP_COUNT = 24;
const ABORT_HOLD_DURATION_MS = 1_200;
const ABORT_TRIGGER_DELAY_MS = 95;
const ABORT_LATENCY_BUDGET_MS = 250;
const FAST_GAME_SETTLE = { onsetCapMs: 25, quiescenceCapMs: 45, pollIntervalMs: 8 };
const OPENCU_SOLID_IMG_W = 320;
const OPENCU_SOLID_IMG_H = 180;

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

function createRealOpenCuBenchHarness() {
  const toolCalls = [];
  let bgColor = [28, 42, 68];
  let clickedOnce = false;
  let blockDelayMs = 0;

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
          const executeTool = () => {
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
              return;
            }
            if (call.name === "click" || call.name === "run_actions") {
              clickedOnce = true;
              bgColor = [220, 96, 54];
              // Deliberately omit inline screenshot so OpenCuActionDriver MUST proactively pull a fresh frame!
              reply({
                content: [{ type: "text", text: `${call.name} ok` }],
              });
              return;
            }
            reply({ content: [{ type: "text", text: `${call.name} ok` }] });
          };
          if (blockDelayMs > 0) {
            setTimeout(executeTool, blockDelayMs);
          } else {
            executeTool();
          }
        }
      });
      stdin.on("finish", () => {
        stdout.end();
        child.emit("exit", 0);
      });
      return child;
    },
  });

  return {
    engine,
    toolCalls,
    setBlockDelayMs(ms) {
      blockDelayMs = ms;
    },
  };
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
    // SUITE 1: Game A — Real-Time Side-Scrolling Platformer (Mario-Style)
    // =========================================================================
    const marioDriver = new BrowserActionDriver({
      engine: browserEngine,
      url: arena.marioUrl,
      agentKey: "bench-mario",
      profileMode: "ephemeral",
      viewport: { width: 1060, height: 680, dpr: 1 },
    });
    const { session: marioSession, spaceId: marioSpaceId, page: marioPage } = await marioDriver.ensureSession();

    const baseMarioPlanner = new MarioTacticalStrategyPlanner();
    const marioPlanner = llmConfig
      ? new LiveLlmTacticalPlanner({
          config: llmConfig,
          fallback: baseMarioPlanner,
          stateSummarizer: summarizeMarioStateForPlanner,
        })
      : baseMarioPlanner;

    const marioLevels = [];
    let totalMarioActions = 0;
    let totalMarioComboOverlapMs = 0;
    let totalMarioAutoRepeats = 0;

    for (let lvl = 0; lvl < MARIO_LEVEL_COUNT; lvl += 1) {
      await marioSession.evalJson(`window.__marioLoadLevel(${lvl})`);
      const lvlStart = performance.now();
      const history = [];
      let cycles = 0;
      let chainSteps = 0;
      let state = await marioSession.evalJson("window.__marioReadState()");

      while (state.status !== "cleared" && cycles < MARIO_MAX_TACTICAL_CYCLES_PER_LEVEL) {
        cycles += 1;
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
          settleOptions: FAST_GAME_SETTLE,
        });
        chainSteps += runRes.metrics.executedActions + runRes.metrics.microBatchSubStepsExecuted;
        history.push(`${goal.id}:${runRes.status}`);
        state = await marioSession.evalJson("window.__marioReadState()");
      }

      const elapsedMs = Math.round(performance.now() - lvlStart);
      totalMarioActions += state.telemetry.keyDownCount;
      totalMarioComboOverlapMs += state.telemetry.comboHoldOverlapMs;
      totalMarioAutoRepeats += state.telemetry.autoRepeatCount;
      marioLevels.push({
        levelIndex: lvl,
        levelName: state.levelName,
        cleared: state.status === "cleared",
        coinsCollected: state.coinsCollected,
        coinsTotal: state.coinsTotal,
        enemiesStomped: state.enemiesStomped,
        deaths: state.deaths,
        score: state.score,
        cycles,
        chainSteps,
        comboHoldOverlapMs: state.telemetry.comboHoldOverlapMs,
        autoRepeatCount: state.telemetry.autoRepeatCount,
        distinctCodes: state.telemetry.distinctCodes,
        stuckKeys: state.telemetry.heldKeys.length,
        elapsedMs,
      });
    }

    // Dedicated 4-Key W/A/D/Space Physics Fidelity Verification (short tap vs sustained combo hold)
    await marioSession.evalJson("window.__marioLoadLevel(0)");
    await marioDriver.executeBatch([{ kind: "key_hold", keys: ["d"], holdMs: 220 }], { captureFrameAfter: false });
    const beforeWad = await marioSession.evalJson("window.__marioReadState()");
    // Prove sustained ["d", "w"] moves right + jumps, and ["a", "w"] moves left + jumps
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
    await marioDriver.executeBatch(
      [{ kind: "key_hold", keys: ["d", "Space"], holdMs: 260 }],
      { captureFrameAfter: false },
    );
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

    // Dedicated Mario CDP Batch Throughput test (real key_down/key_up/mouse_move burst)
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

    // Dedicated Mario Mid-Flight AbortSignal Emergency Stop test during sustained D+Space hold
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

    marioPlanner.close?.();
    marioDriver.dispose();

    const marioClearedCount = marioLevels.filter((l) => l.cleared).length;
    const marioCoinsCollected = marioLevels.reduce((s, l) => s + l.coinsCollected, 0);
    const marioCoinsTotal = marioLevels.reduce((s, l) => s + l.coinsTotal, 0);
    const marioSummary = {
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
      totalKeyDownEvents: totalMarioActions,
      wadSpaceComboVerified: wadSpaceAllVerified,
      wadSpaceDistinctCodes: [...wadCodes].sort(),
      abortLatencyMs: abortRes.abortLatencyMs ?? -1,
      abortStoppedCleanly: abortRes.aborted === true && afterAbortMario.telemetry.heldKeys.length === 0,
      abortStuckKeys: afterAbortMario.telemetry.heldKeys.length,
      levels: marioLevels,
    };

    // =========================================================================
    // SUITE 2: Game B — 14-Tile Mahjong Turn-Based Strategy (5 Real Seeded Hands)
    // =========================================================================
    const mjDriver = new BrowserActionDriver({
      engine: browserEngine,
      url: arena.mahjongUrl,
      agentKey: "bench-mahjong",
      profileMode: "ephemeral",
      viewport: { width: 1140, height: 760, dpr: 1 },
    });
    const { session: mjSession, spaceId: mjSpaceId, page: mjPage } = await mjDriver.ensureSession();

    const baseMjPlanner = new MahjongTacticalStrategyPlanner();
    const mjPlanner = llmConfig
      ? new LiveLlmTacticalPlanner({
          config: llmConfig,
          fallback: baseMjPlanner,
          stateSummarizer: summarizeMahjongStateForPlanner,
        })
      : baseMjPlanner;

    const mahjongHands = [];
    for (const seed of MAHJONG_BENCH_SEEDS) {
      await mjSession.evalJson(`window.__mahjongStart(${seed})`);
      const handStart = performance.now();
      const history = [];
      let decisions = 0;
      let totalExecutorSteps = 0;
      let state = await mjSession.evalJson("window.__mahjongReadState()");

      while (state.phase !== "finished" && decisions < MAHJONG_MAX_TURNS_PER_HAND) {
        decisions += 1;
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
          settleOptions: FAST_GAME_SETTLE,
        });
        totalExecutorSteps += runRes.stepsExecuted;
        history.push(`${goal.id}:${runRes.status}`);
        state = await mjSession.evalJson("window.__mahjongReadState()");
      }

      const elapsedMs = Math.round(performance.now() - handStart);
      const shantenReduced = state.minShanten < state.initialShanten;
      const shantenDrop = Math.max(0, state.initialShanten - state.minShanten);
      const isWin = state.outcome === "tsumo" || state.outcome === "ron";
      const reachedTenpaiOrWin = isWin || state.outcome === "ryuukyoku_tenpai" || state.minShanten <= 0;

      mahjongHands.push({
        seed,
        outcome: state.outcome,
        yaku: state.yaku,
        score: state.score,
        initialShanten: state.initialShanten,
        minShanten: state.minShanten,
        shantenDrop,
        shantenReduced,
        isWin,
        reachedTenpaiOrWin,
        decisions,
        totalExecutorSteps,
        avgStepsPerTurn: Number((totalExecutorSteps / Math.max(1, decisions)).toFixed(2)),
        avgTurnMs: Number((elapsedMs / Math.max(1, decisions)).toFixed(1)),
        validDiscards: state.telemetry.validDiscards,
        illegalActions: state.telemetry.illegalActions,
        ponCount: state.telemetry.ponCount,
        kanCount: state.telemetry.kanCount,
        tsumoCount: state.telemetry.tsumoCount,
        ronCount: state.telemetry.ronCount,
        elapsedMs,
      });
    }

    mjPlanner.close?.();
    mjDriver.dispose();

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
      totalCalls: {
        pon: mahjongHands.reduce((s, h) => s + h.ponCount, 0),
        kan: mahjongHands.reduce((s, h) => s + h.kanCount, 0),
        tsumo: mahjongHands.reduce((s, h) => s + h.tsumoCount, 0),
        ron: mahjongHands.reduce((s, h) => s + h.ronCount, 0),
      },
      hands: mahjongHands,
    };

    // =========================================================================
    // SUITE 3: OpenCuActionDriver + Real ComputerUseEngine Verification
    // =========================================================================
    const cuHarness = createRealOpenCuBenchHarness();
    let opencuSummary;
    try {
      // Establish a normal user/assistant OpenCU session BEFORE action-chain runs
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

      const obs1 = await cuDriver.observe();
      const seqBeforeClick = cuDriver.frameSlot.sequence;
      const frameBefore = obs1.latestFrame;
      assert.ok(frameBefore, "OpenCuActionDriver.observe() must populate LatestFrameSlot");

      // Multi-display negative-origin coordinate mapping check
      const mappedCenter = cuDriver.mapImagePixelToLogical(OPENCU_SOLID_IMG_W / 2, OPENCU_SOLID_IMG_H / 2);
      const expectedCenterX = -1920 + 1280 / 2;
      const expectedCenterY = -120 + 720 / 2;
      const coordErrPt = Math.hypot(mappedCenter.x - expectedCenterX, mappedCenter.y - expectedCenterY);

      // Run batch click + CJK text paste via ActionChainExecutor -> triggers proactive post-click frame pull!
      let execTurn = 0;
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

      const frameAfter = cuDriver.frameSlot.peek();
      const postClickMad =
        frameBefore && frameAfter
          ? Number(computeTrimmedMad(frameBefore.thumb64x40, frameAfter.thumb64x40).toFixed(4))
          : 0;
      const postClickFramePulled = cuDriver.postActionFramePulls > 0 && cuDriver.frameSlot.sequence > seqBeforeClick;
      await cuDriver.closeIsolatedSession();

      // Emergency-stop isolation check: abort a 2nd OpenCuActionDriver mid-batch and verify user session is UNPOISONED!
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
      await abortDriver.closeIsolatedSession();

      const userSessionAfter = await cuHarness.engine.act({
        agentKey: "__assistant__",
        tool: "get_app_state",
        args: { app: "StudioBench", includeScreenshot: true },
      });

      const runActionsCall = cuHarness.toolCalls.find((c) => c.name === "run_actions");
      opencuSummary = {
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
      };
    } finally {
      await cuHarness.engine.shutdown();
    }

    // Strict objective quality gates
    const gates = {
      marioClearRatePass: marioSummary.clearRatePct === 100,
      marioCoinRatePass: marioSummary.coinRatePct >= 60,
      marioComboHoldPass:
        marioSummary.comboHoldOverlapMs > 300 &&
        marioSummary.wadSpaceComboVerified === true &&
        marioSummary.abortStuckKeys === 0,
      marioAbortLatencyPass: marioSummary.abortStoppedCleanly && marioSummary.abortLatencyMs <= ABORT_LATENCY_BUDGET_MS,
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
      // Chrome profile lockfiles may linger briefly on shutdown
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
  console.log(`Planner Mode: ${report.mode}`);

  console.log("\n--- Game A: Side-Scrolling Platformer (Real 60fps HTML5 Canvas + CDP) ---");
  console.log("| Level | Cleared | Coins | Stomps | Deaths | Cycles | Combo Hold (ms) | AutoRepeat | Stuck Keys | Time (ms) |");
  console.log("|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|");
  for (const l of report.mario.levels) {
    console.log(
      `| ${l.levelName} | ${l.cleared ? "PASS" : "FAIL"} | ${l.coinsCollected}/${l.coinsTotal} | ${l.enemiesStomped} | ${l.deaths} | ${l.cycles} | ${l.comboHoldOverlapMs} | ${l.autoRepeatCount} | ${l.stuckKeys} | ${l.elapsedMs} |`,
    );
  }
  console.log(
    `Mario Summary: Clear=${report.mario.levelsCleared}/${report.mario.levelsTotal} (${report.mario.clearRatePct}%), ` +
      `Coins=${report.mario.coinsCollected}/${report.mario.coinsTotal} (${report.mario.coinRatePct}%), ` +
      `Burst=${report.mario.batchThroughputActionsPerSec} actions/sec (${report.mario.batchStepsExecuted} steps/${report.mario.batchElapsedMs}ms), ` +
      `ComboHold=${report.mario.comboHoldOverlapMs}ms, W/A/D/Space=${report.mario.wadSpaceComboVerified ? "PASS" : "FAIL"} (${report.mario.wadSpaceDistinctCodes.join(",")}), AbortLatency=${report.mario.abortLatencyMs}ms (stuckKeys=${report.mario.abortStuckKeys})`,
  );

  console.log("\n--- Game B: 14-Tile Mahjong Turn-Based Strategy (Real HTML5 Table + CDP) ---");
  console.log("| Seed | Outcome | Initial->Min Shanten | Decisions | Steps/Turn | Avg Turn (ms) | Valid/Illegal | Pon/Kan/Win | Score |");
  console.log("|---:|---|---|---:|---:|---:|---|---|---:|");
  for (const h of report.mahjong.hands) {
    console.log(
      `| ${h.seed} | ${h.outcome} | ${h.initialShanten} -> ${h.minShanten} | ${h.decisions} | ${h.avgStepsPerTurn} | ${h.avgTurnMs} | ${h.validDiscards}/${h.illegalActions} | ${h.ponCount}/${h.kanCount}/${h.tsumoCount + h.ronCount} | ${h.score} |`,
    );
  }
  console.log(
    `Mahjong Summary: ShantenReduction=${report.mahjong.shantenReducedHands}/${report.mahjong.handsPlayed} (${report.mahjong.shantenReductionRatePct}%, avgDrop=${report.mahjong.avgShantenDrop}), ` +
      `LegalCompliance=${report.mahjong.legalDiscardCompliancePct}% (${report.mahjong.validDiscards} valid / ${report.mahjong.illegalActions} illegal), ` +
      `Win=${report.mahjong.wins}/${report.mahjong.handsPlayed} (${report.mahjong.winRatePct}%), ` +
      `TenpaiOrWin=${report.mahjong.tenpaiOrWinCount}/${report.mahjong.handsPlayed} (${report.mahjong.tenpaiOrWinRatePct}%), ` +
      `AvgSteps/Turn=${report.mahjong.avgDecisionStepsPerTurn}, AvgTurn=${report.mahjong.avgTurnMs}ms`,
  );

  console.log("\n--- Suite 3: OpenCuActionDriver + Real ComputerUseEngine Verification ---");
  console.log(
    `OpenCU Summary: status=${report.opencu.chainStatus}, run_actions=${report.opencu.usedRunActionsBatch}, ` +
      `cjkPaste=${report.opencu.cjkUsedPasteFormatText}, postClickFramePull=${report.opencu.postClickFramePulled} (pulls=${report.opencu.postActionFramePulls}, MAD=${report.opencu.postClickFrameDiffMad}), ` +
      `coordErr=${report.opencu.coordMappingErrorPt}pt, abortIsolated=${report.opencu.abortStoppedMidBatch}, userSessionUnpoisoned=${report.opencu.userSessionUnpoisonedAfterAbort}`,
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
