/**
 * Core Universal Fast Action-Chain Executor (Native Desktop Computer Use First-Class).
 *
 * Implements:
 * 1. 4-Rung Desktop Grounding Waterfall:
 *    - Rung 0: Native AX pruning (`<= 23` refs `@d1..@d23` + `none`)
 *    - Rung 1: Object-Centric Auto-SoM (`@v1..@v23` contour + OCR external badges) when AX < 3,
 *              `none_probability >= 0.20`, or 2x unchanged ref clicks
 *    - Rung 2: Pluggable Tier-2 pixel-grounding adapter hook (`x, y` direct) when Auto-SoM still
 *              returns `none_probability >= 0.20` or `conf < 0.55`
 *    - Rung 3: Coarse 6x4 (+/-18% overlap) region select -> cropped 640px local Auto-SoM snap
 * 2. All 5 RL / Policy Loop Safeguards:
 *    - Action Masking (zero-token masking of failed `(stateHash, actionId, targetRef)` pairs)
 *    - Confidence + Margin Dual Gate (`top1 < 0.75` or `top1 - top2 < 0.20`)
 *    - `none_probability >= 0.20` OOD / Truncation Escalation
 *    - Deterministic State-Hash + 2-Cycle Oscillation Watchdog (zero magic time windows)
 *    - Non-Bypassable Safety Risk Gate + Focus Guard + Secure-Input Pause + Mouse Wins +
 *      Double-Esc Abort + Atomic Micro-Batching + 2-Phase `trimmedMAD` Frame-Diff Early Exit
 */
import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";
import {
  ACTION_CHAIN_DONE_CONF_THRESHOLD,
  ACTION_CHAIN_DONE_NOUL_THRESHOLD,
  ACTION_CHAIN_HANDOFF_SIGNAL,
  ACTION_CHAIN_JPEG_MAX_WIDTH,
  ACTION_CHAIN_JPEG_QUALITY,
  ACTION_CHAIN_LOW_CONF_STREAK_LIMIT,
  ACTION_CHAIN_MARGIN_MIN_DELTA,
  ACTION_CHAIN_MAX_CANDIDATES,
  ACTION_CHAIN_MAX_MICRO_BATCH_DEPTH,
  ACTION_CHAIN_MAX_MICRO_BATCH_STEPS,
  ACTION_CHAIN_MIN_CANDIDATES_FOR_AX_ONLY,
  ACTION_CHAIN_MIN_CANDIDATES_READY,
  ACTION_CHAIN_NONE_PROB_THRESHOLD,
  ACTION_CHAIN_SOM_CONF_FLOOR,
  ACTION_CHAIN_SOM_MAX_WIDTH,
  ACTION_CHAIN_STALL_LIMIT,
  ACTION_CHAIN_VISUAL_FALLBACK_CONF,
  validateAndNormalizeActionChainParams,
  type ActionChainActionDef,
  type ActionChainGroundingMode,
  type ActionChainMetrics,
  type ActionChainMicroStep,
  type ActionChainRunParams,
  type ActionChainRunResult,
  type ActionChainStepTrace,
  type ActionChainVerifyExpect,
  type NormalizedActionChainRun,
} from "@herdr-pocket/protocol";
import { decodeJpegToRgba, encodeRgbaToJpeg } from "../portal/thumbResize.ts";
import { pruneAndRankDesktopCandidates, type DesktopAxNode, type RankedUiCandidate } from "./candidateRanker.ts";
import type { NormalizedBox } from "./coordinateSpace.ts";
import {
  createDecisionBackend,
  DecisionBackendTimeoutError,
  type DecisionBackend,
  type MockDecisionPolicyFn,
} from "./decisionBackend.ts";
import type { ActionChainObservation, ActionChainTargetDriver } from "./desktopDriver.ts";
import {
  encodeSlotJpegForModel,
  waitForTwoPhaseFrameDiffSettle,
  type StreamFrameEntry,
} from "./latestFrameSlot.ts";
import {
  evaluateActionSafety,
  HumanTakeoverGuard,
  sharedActionChainAbortRegistry,
  type ActionChainAbortRegistry,
} from "./safetyGuard.ts";
import {
  buildObjectCentricAutoSom,
  buildRung3CoarseGridOverlay,
  cropRgbaRegion,
  type Tier2PixelGrounder,
} from "./visualGrid.ts";

const TRANSITION_READY_POLL_MS = 40;
const TRANSITION_READY_MAX_WAIT_MS = 320;

export interface ActionChainExecutorDeps {
  driver: ActionChainTargetDriver;
  backend?: DecisionBackend;
  mockPolicy?: MockDecisionPolicyFn;
  apiKey?: string;
  tier2Grounder?: Tier2PixelGrounder;
  takeoverGuard?: HumanTakeoverGuard;
  abortRegistry?: ActionChainAbortRegistry;
  signal?: AbortSignal;
  /** Optional settle hooks (for deterministic benchmark timing tests without wall-clock sleeps). */
  settleOptions?: {
    onsetCapMs?: number;
    quiescenceCapMs?: number;
    pollIntervalMs?: number;
    nowMs?: () => number;
    sleepMs?: (ms: number, signal?: AbortSignal) => Promise<void>;
  };
}

function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx]!.toFixed(2));
}

function computeStateHash(
  obs: ActionChainObservation,
  candidates: readonly RankedUiCandidate[],
  mode: ActionChainGroundingMode,
  zoomRegion: NormalizedBox | null,
): string {
  const refsSig = candidates
    .map((c) => `${c.ref}:${c.role}:${c.label}:${Math.round(c.center.x)},${Math.round(c.center.y)}:${c.focused ? 1 : 0}`)
    .join("|");
  const zoomSig = zoomRegion
    ? `${zoomRegion.x.toFixed(3)},${zoomRegion.y.toFixed(3)},${zoomRegion.width.toFixed(3)},${zoomRegion.height.toFixed(3)}`
    : "full";
  const thumbHash = obs.latestFrame?.thumbHash ?? "no_frame";
  const payload = [
    mode,
    obs.appName,
    obs.windowTitle,
    obs.windowId,
    obs.url ?? "",
    obs.focusedElementSig ?? "",
    thumbHash,
    zoomSig,
    refsSig,
  ].join("\0");
  return createHash("sha256").update(payload).digest("hex").slice(0, 16);
}

function checkHardVerifyExpect(
  obs: ActionChainObservation,
  expect: ActionChainVerifyExpect | undefined,
): boolean {
  if (!expect) return true;
  if (expect.appNameContains && !obs.appName.toLowerCase().includes(expect.appNameContains.toLowerCase())) {
    return false;
  }
  if (
    expect.windowTitleContains &&
    !obs.windowTitle.toLowerCase().includes(expect.windowTitleContains.toLowerCase())
  ) {
    return false;
  }
  if (expect.urlContains && !(obs.url ?? "").toLowerCase().includes(expect.urlContains.toLowerCase())) {
    return false;
  }
  const haystack = `${obs.windowTitle}\n${obs.visibleText}\n${obs.axRoots.map((n) => `${n.label ?? ""} ${n.title ?? ""} ${n.value ?? ""}`).join(" ")}`.toLowerCase();
  if (expect.visibleTextContains && !haystack.includes(expect.visibleTextContains.toLowerCase())) {
    return false;
  }
  if (expect.absentTextContains && haystack.includes(expect.absentTextContains.toLowerCase())) {
    return false;
  }
  return true;
}

/**
 * Expands a caller-authored `microBatch` into a flat list of primitive steps (bounded & acyclic),
 * also returning every referenced `ActionChainActionDef` so the non-bypassable safety gate
 * inspects every wrapped sub-action before execution.
 */
function expandMicroBatchWithRefs(
  action: ActionChainActionDef,
  actionMap: ReadonlyMap<string, ActionChainActionDef>,
  depth = 1,
): { steps: ActionChainMicroStep[]; referencedActions: ActionChainActionDef[] } {
  if (!action.microBatch || action.microBatch.length === 0) {
    return { steps: [], referencedActions: [] };
  }
  if (depth > ACTION_CHAIN_MAX_MICRO_BATCH_DEPTH) {
    return { steps: [], referencedActions: [] };
  }
  const flat: ActionChainMicroStep[] = [];
  const referencedActions: ActionChainActionDef[] = [];
  for (const step of action.microBatch) {
    if (flat.length >= ACTION_CHAIN_MAX_MICRO_BATCH_STEPS) break;
    if (step.actionId) {
      const refDef = actionMap.get(step.actionId);
      if (!refDef) continue;
      referencedActions.push(refDef);
      if (refDef.microBatch && refDef.microBatch.length > 0) {
        const nested = expandMicroBatchWithRefs(refDef, actionMap, depth + 1);
        flat.push(...nested.steps);
        referencedActions.push(...nested.referencedActions);
      } else if (refDef.kind !== "batch") {
        flat.push({
          kind: refDef.kind,
          targetMode: step.targetMode ?? refDef.targetMode,
          refId: step.refId,
          slotKey: step.slotKey ?? refDef.slotKey,
          text: step.text ?? refDef.text,
          key: step.key ?? refDef.key,
          keys: step.keys ?? refDef.keys,
          holdMs: step.holdMs ?? refDef.holdMs,
          modifiers: step.modifiers ?? refDef.modifiers,
          button: step.button ?? refDef.button,
          url: step.url ?? refDef.url,
          appName: step.appName ?? refDef.appName,
          scrollDelta: step.scrollDelta ?? refDef.scrollDelta,
          dragDelta: step.dragDelta ?? refDef.dragDelta,
          dragSteps: step.dragSteps ?? refDef.dragSteps,
          dragDurationMs: step.dragDurationMs ?? refDef.dragDurationMs,
          point: step.point ?? refDef.point,
          waitMs: step.waitMs ?? refDef.waitMs,
        });
      }
    } else if (step.kind) {
      flat.push(step);
    }
  }
  return {
    steps: flat.slice(0, ACTION_CHAIN_MAX_MICRO_BATCH_STEPS),
    referencedActions,
  };
}

interface PointSafetyTarget {
  label: string;
  role: string;
  isSensitive: boolean;
  isDestructive: boolean;
}

const POINT_SAFETY_AX_VISIT_CAP = 800;

function pointInsideRect(
  pt: { x: number; y: number },
  rect: { x: number; y: number; width: number; height: number } | undefined,
): boolean {
  if (!rect || rect.width <= 0 || rect.height <= 0) return false;
  return pt.x >= rect.x && pt.x <= rect.x + rect.width && pt.y >= rect.y && pt.y <= rect.y + rect.height;
}

/**
 * Collects every candidate and raw AX node whose bounds contain `pt`, so explicit-coordinate
 * clicks (`microBatch` inline `point`, direct action `point`, or Tier-2 pixel grounder) can never
 * bypass destructive or sensitive (`AXSecureTextField`) safety gates even if pruned from Top-23.
 */
function collectSafetyTargetsAtPoint(
  pt: { x: number; y: number } | undefined,
  candidates: readonly RankedUiCandidate[],
  axRoots: readonly DesktopAxNode[],
): PointSafetyTarget[] {
  if (!pt) return [];
  const hits: PointSafetyTarget[] = [];
  for (const c of candidates) {
    if (pointInsideRect(pt, c.bounds)) {
      hits.push({
        label: c.label,
        role: c.role,
        isSensitive: c.isSensitive,
        isDestructive: c.isDestructive,
      });
    }
  }
  const stack: DesktopAxNode[] = [...axRoots];
  let visited = 0;
  while (stack.length > 0 && visited < POINT_SAFETY_AX_VISIT_CAP) {
    const node = stack.pop()!;
    visited += 1;
    if (node.hidden) continue;
    if (pointInsideRect(pt, node.bounds)) {
      const label = (node.title || node.description || node.value || "").trim();
      const isSensitive = Boolean(node.isSensitive || /^AXSecureTextField$/i.test(node.role));
      const isDestructive = Boolean(node.isDestructive);
      if (isSensitive || isDestructive || label) {
        hits.push({
          label,
          role: node.role,
          isSensitive,
          isDestructive,
        });
      }
    }
    if (node.children && node.children.length > 0) {
      for (const child of node.children) stack.push(child);
    }
  }
  return hits;
}

function getFrameRgba(frame: StreamFrameEntry | null | undefined): { rgba: Uint8Array; width: number; height: number } | null {
  if (!frame) return null;
  if (frame.rgba && frame.width > 0 && frame.height > 0) {
    return { rgba: frame.rgba, width: frame.width, height: frame.height };
  }
  if (frame.jpegBytes && frame.jpegBytes.length > 4) {
    return decodeJpegToRgba(frame.jpegBytes);
  }
  return null;
}

function buildMetrics(
  trace: readonly ActionChainStepTrace[],
  counters: {
    executedActions: number;
    microBatchSubStepsExecuted: number;
    earlyExitSettles: number;
    visualFallbacks: number;
    gridZooms: number;
    maskedPairs: number;
    oscillationsDetected: number;
    safetyBlocks: number;
  },
): ActionChainMetrics {
  return {
    totalSteps: trace.length,
    ...counters,
    observeP50Ms: percentile(trace.map((t) => t.observeMs), 50),
    observeP95Ms: percentile(trace.map((t) => t.observeMs), 95),
    decisionP50Ms: percentile(trace.map((t) => t.decisionMs), 50),
    decisionP95Ms: percentile(trace.map((t) => t.decisionMs), 95),
    settleP50Ms: percentile(trace.map((t) => t.settleMs), 50),
    settleP95Ms: percentile(trace.map((t) => t.settleMs), 95),
    stepP50Ms: percentile(trace.map((t) => t.totalStepMs), 50),
    stepP95Ms: percentile(trace.map((t) => t.totalStepMs), 95),
  };
}

/**
 * Executes a validated 2-parameter fast action chain (`{ goal, actions }`) to completion,
 * escalation, safety handoff, cancellation, or budget exhaustion.
 */
export async function runActionChain(
  rawParams: ActionChainRunParams,
  deps: ActionChainExecutorDeps,
): Promise<ActionChainRunResult> {
  const startedWall = performance.now();
  const spec: NormalizedActionChainRun = validateAndNormalizeActionChainParams(rawParams);
  const registry = deps.abortRegistry ?? sharedActionChainAbortRegistry;
  const runAbort = registry.register(spec.runId);
  const combinedSignal = deps.signal
    ? AbortSignal.any([runAbort.signal, deps.signal])
    : runAbort.signal;

  const ownsBackend = !deps.backend;
  const backend =
    deps.backend ??
    createDecisionBackend(spec.backend, {
      apiKey: deps.apiKey,
      mockPolicy: deps.mockPolicy,
    });

  const takeoverGuard =
    deps.takeoverGuard ??
    new HumanTakeoverGuard({
      onTriggered: (d) => {
        if (d.state === "ABORTED_BY_HUMAN") {
          runAbort.abort("ABORTED_BY_HUMAN");
        }
      },
    });

  const actionMap = new Map(spec.actions.map((a) => [a.id, a]));
  const trace: ActionChainStepTrace[] = [];
  const recentHistory: string[] = [];
  const stateHashHistory: string[] = [];
  const maskedPairsByState = new Map<string, Set<string>>();
  const unchangedRefClicks = new Map<string, number>();

  const counters = {
    executedActions: 0,
    microBatchSubStepsExecuted: 0,
    earlyExitSettles: 0,
    visualFallbacks: 0,
    gridZooms: 0,
    maskedPairs: 0,
    oscillationsDetected: 0,
    safetyBlocks: 0,
  };

  let initialCursor: { x: number; y: number } | undefined;
  let lastObs: ActionChainObservation | null = null;
  let forceRung1AutoSom = false;
  let forceRung3CoarseGrid = false;
  let activeZoomRegion: NormalizedBox | null = null;
  let zoomDepth = 0;
  let lowConfStreak = 0;
  let stallStreak = 0;
  let lastExecutedPairKey: string | null = null;
  let lastExecutedStateHash: string | null = null;

  const finalize = async (
    status: ActionChainRunResult["status"],
    summary: string,
    extra?: {
      reason?: string;
      verified?: boolean;
      handoff?: boolean;
      takeoverState?: ActionChainRunResult["takeoverState"];
    },
  ): Promise<ActionChainRunResult> => {
    try {
      await deps.driver.releaseAllModifiers?.();
      if (
        status === "done" &&
        spec.goal.safetyPolicy.restoreCursorOnDone &&
        initialCursor &&
        !takeoverGuard.isHalted()
      ) {
        await deps.driver.restoreCursor?.(initialCursor);
      }
    } finally {
      registry.unregister(spec.runId);
      if (ownsBackend) backend.close?.();
    }

    return {
      runId: spec.runId,
      status,
      summary,
      ...(extra?.reason ? { reason: extra.reason } : {}),
      stepsExecuted: trace.length,
      elapsedMs: Number((performance.now() - startedWall).toFixed(2)),
      ...(lastObs?.appName ? { finalApp: lastObs.appName } : {}),
      ...(lastObs?.windowTitle ? { finalWindowTitle: lastObs.windowTitle } : {}),
      ...(lastObs?.url ? { finalUrl: lastObs.url } : {}),
      ...(extra?.verified !== undefined ? { verified: extra.verified } : {}),
      ...(extra?.handoff ? { handoffSignal: ACTION_CHAIN_HANDOFF_SIGNAL } : {}),
      ...(extra?.takeoverState ? { takeoverState: extra.takeoverState } : {}),
      metrics: buildMetrics(trace, counters),
      trace,
    };
  };

  try {
    for (let step = 1; step <= spec.budgets.maxSteps; step += 1) {
      const stepStart = performance.now();

      // Budget & abort checks before observation
      if (performance.now() - startedWall >= spec.budgets.maxWallMs) {
        return await finalize("budget_exhausted", `达到总时间预算 ${spec.budgets.maxWallMs}ms，已停止`, {
          reason: "max_wall_ms_reached",
        });
      }
      if (takeoverGuard.takeoverState === "ABORTED_BY_HUMAN" || combinedSignal.aborted) {
        return await finalize("cancelled", takeoverGuard.takeoverReason ?? "动作链已由人工急停取消", {
          reason: takeoverGuard.takeoverState ?? "cancelled",
          takeoverState: takeoverGuard.takeoverState ?? undefined,
        });
      }
      if (takeoverGuard.takeoverState === "PAUSED_BY_HUMAN") {
        return await finalize("handoff_required", takeoverGuard.takeoverReason ?? "检测到人工接管鼠标（Mouse Wins），已暂停动作链", {
          reason: "PAUSED_BY_HUMAN",
          handoff: true,
          takeoverState: "PAUSED_BY_HUMAN",
        });
      }

      // 1. Observe current surface (AX + O(1) frame slot)
      const obsStart = performance.now();
      let obs = await deps.driver.observe({
        includeVisual: forceRung1AutoSom || forceRung3CoarseGrid,
      });
      if (step === 1 && obs.cursor) {
        initialCursor = { ...obs.cursor };
        takeoverGuard.recordAgentPointer(obs.cursor.x, obs.cursor.y);
      }

      // Mouse Wins cursor snapshot check
      if (spec.goal.safetyPolicy.mouseWinsAbort && obs.cursor) {
        const cursorCheck = takeoverGuard.observeCursorSnapshot(obs.cursor.x, obs.cursor.y);
        if (cursorCheck.triggered) {
          return await finalize(
            cursorCheck.state === "ABORTED_BY_HUMAN" ? "cancelled" : "handoff_required",
            cursorCheck.reason ?? "Mouse Wins 人工接管",
            {
              reason: cursorCheck.state,
              handoff: cursorCheck.state === "PAUSED_BY_HUMAN",
              takeoverState: cursorCheck.state,
            },
          );
        }
      }

      // Unconditional Hard Secure Input check before any decision or action (never bypassable!)
      if (obs.secureEventInputEnabled || /^AXSecureTextField$/i.test(obs.focusedRole ?? "")) {
        counters.safetyBlocks += 1;
        return await finalize(
          "handoff_required",
          "检测到系统安全输入（IsSecureEventInputEnabled / AXSecureTextField），已硬暂停并转交人工",
          { reason: "secure_input_active", handoff: true },
        );
      }

      // Rung 0: AX pruning & Top-23 re-ranking
      const refPrefix = deps.driver.mode === "browser" ? "@e" : "@d";
      let axRanked = pruneAndRankDesktopCandidates(obs.axRoots, {
        goalText: `${spec.goal.objective} ${spec.goal.doneCriteria}`,
        clipRect: obs.bounds,
        refPrefix,
        maxCandidates: ACTION_CHAIN_MAX_CANDIDATES,
      });

      // Empty-transition grace wait (when total target_ref options `candidates + none` < 2, i.e. 0 candidates)
      if (
        axRanked.candidates.length + 1 < ACTION_CHAIN_MIN_CANDIDATES_READY &&
        !obs.latestFrame &&
        !forceRung1AutoSom &&
        !combinedSignal.aborted
      ) {
        const waitEnd = performance.now() + TRANSITION_READY_MAX_WAIT_MS;
        while (performance.now() < waitEnd && !combinedSignal.aborted) {
          await new Promise((r) => setTimeout(r, TRANSITION_READY_POLL_MS));
          obs = await deps.driver.observe();
          axRanked = pruneAndRankDesktopCandidates(obs.axRoots, {
            goalText: `${spec.goal.objective} ${spec.goal.doneCriteria}`,
            clipRect: obs.bounds,
            refPrefix,
            maxCandidates: ACTION_CHAIN_MAX_CANDIDATES,
          });
          if (axRanked.candidates.length + 1 >= ACTION_CHAIN_MIN_CANDIDATES_READY || obs.latestFrame) break;
        }
      }

      lastObs = obs;

      // Determine active grounding rung (4-Rung Waterfall)
      let groundingMode: ActionChainGroundingMode = deps.driver.mode === "browser" ? "dom" : "ax";
      let activeCandidates: RankedUiCandidate[] = axRanked.candidates;
      let visualFramePayload: { base64: string; mime: "image/jpeg" | "image/png" } | undefined;
      let usedVisualFrame = false;
      let rung3Cells: ReturnType<typeof buildRung3CoarseGridOverlay>["cells"] | null = null;

      const needsAutoSom =
        forceRung1AutoSom ||
        (deps.driver.mode === "desktop" &&
          axRanked.candidates.length < ACTION_CHAIN_MIN_CANDIDATES_FOR_AX_ONLY &&
          Boolean(obs.latestFrame));

      if (forceRung3CoarseGrid && obs.latestFrame) {
        const decoded = getFrameRgba(obs.latestFrame);
        if (decoded) {
          const grid = buildRung3CoarseGridOverlay({
            rgba: decoded.rgba,
            width: decoded.width,
            height: decoded.height,
            geometry: obs.latestFrame.geometry,
            parentRegion: activeZoomRegion ?? undefined,
          });
          rung3Cells = grid.cells;
          activeCandidates = grid.candidates.slice(0, ACTION_CHAIN_MAX_CANDIDATES);
          groundingMode = "coarse_grid_snap";
          const jpeg = encodeRgbaToJpeg(grid.annotatedRgba, decoded.width, decoded.height, ACTION_CHAIN_JPEG_QUALITY);
          visualFramePayload = { base64: jpeg.toString("base64"), mime: "image/jpeg" };
          usedVisualFrame = true;
          counters.visualFallbacks += 1;
        }
      } else if (needsAutoSom && obs.latestFrame) {
        const decoded = getFrameRgba(obs.latestFrame);
        if (decoded) {
          const source = activeZoomRegion
            ? cropRgbaRegion(decoded.rgba, decoded.width, decoded.height, obs.latestFrame.geometry, activeZoomRegion)
            : { rgba: decoded.rgba, width: decoded.width, height: decoded.height, geometry: obs.latestFrame.geometry };

          const autoSom = buildObjectCentricAutoSom({
            rgba: source.rgba,
            width: source.width,
            height: source.height,
            geometry: source.geometry,
            ocrBoxes: activeZoomRegion ? undefined : obs.ocrBoxes,
            goalText: `${spec.goal.objective} ${spec.goal.doneCriteria}`,
            maxProposals: ACTION_CHAIN_MAX_CANDIDATES,
          });
          if (autoSom.candidates.length > 0) {
            activeCandidates = autoSom.candidates;
            groundingMode = "auto_som";
            const jpeg = encodeRgbaToJpeg(
              autoSom.annotatedRgba,
              autoSom.width,
              autoSom.height,
              ACTION_CHAIN_JPEG_QUALITY,
            );
            visualFramePayload = { base64: jpeg.toString("base64"), mime: "image/jpeg" };
            usedVisualFrame = true;
            counters.visualFallbacks += 1;
          }
        }
      }

      const observeMs = performance.now() - obsStart;
      const stateHash = computeStateHash(obs, activeCandidates, groundingMode, activeZoomRegion);

      // Update stall & oscillation watchdog against prior executed step (deterministic, zero magic time windows!)
      let prevStateChanged = true;
      if (lastExecutedStateHash !== null) {
        prevStateChanged = stateHash !== lastExecutedStateHash;
        if (trace.length > 0) {
          trace[trace.length - 1]!.stateChanged = prevStateChanged;
        }
        if (!prevStateChanged) {
          stallStreak += 1;
          if (lastExecutedPairKey) {
            let masked = maskedPairsByState.get(lastExecutedStateHash);
            if (!masked) {
              masked = new Set();
              maskedPairsByState.set(lastExecutedStateHash, masked);
            }
            if (!masked.has(lastExecutedPairKey)) {
              masked.add(lastExecutedPairKey);
              counters.maskedPairs += 1;
            }
            const refOnly = lastExecutedPairKey.split("::")[1] ?? "";
            if (refOnly && refOnly !== "none") {
              const count = (unchangedRefClicks.get(refOnly) ?? 0) + 1;
              unchangedRefClicks.set(refOnly, count);
              // Round-5 rule: 2x unchanged clicks on same AX ref -> escalate to Rung 1 Auto-SoM!
              if (count >= ACTION_CHAIN_STALL_LIMIT && groundingMode === "ax" && obs.latestFrame) {
                forceRung1AutoSom = true;
              }
            }
          }
        } else {
          stallStreak = 0;
        }
      }

      // 2-cycle oscillation check: S_t === S_{t-2} and S_t !== S_{t-1}
      const isTwoCycleOscillation =
        stateHashHistory.length >= 2 &&
        stateHashHistory[stateHashHistory.length - 2] === stateHash &&
        stateHashHistory[stateHashHistory.length - 1] !== stateHash;
      if (isTwoCycleOscillation) {
        counters.oscillationsDetected += 1;
        if (lastExecutedPairKey) {
          let masked = maskedPairsByState.get(stateHash);
          if (!masked) {
            masked = new Set();
            maskedPairsByState.set(stateHash, masked);
          }
          if (!masked.has(lastExecutedPairKey)) {
            masked.add(lastExecutedPairKey);
            counters.maskedPairs += 1;
          }
        }
      }
      stateHashHistory.push(stateHash);

      // Build active action/candidate mask for this state
      const maskedPairsForState = maskedPairsByState.get(stateHash) ?? new Set<string>();
      const filteredCandidates = activeCandidates.filter((c) => {
        // Mask out candidate only if ALL target-taking actions on it are already masked for this state.
        const targetActions = spec.actions.filter((a) => a.targetMode !== "none");
        if (targetActions.length === 0) return true;
        return targetActions.some((a) => !maskedPairsForState.has(`${a.id}::${c.ref}`));
      });
      const maskedActionIds = new Set<string>();
      for (const act of spec.actions) {
        if (act.targetMode === "none" && maskedPairsForState.has(`${act.id}::none`)) {
          maskedActionIds.add(act.id);
        }
      }

      if (stallStreak >= ACTION_CHAIN_STALL_LIMIT && filteredCandidates.length === 0 && maskedActionIds.size >= spec.actions.length) {
        return await finalize("escalate", "界面状态连续停滞且所有可行动作已屏蔽，升级交由高层规划器处理", {
          reason: "stall_exhausted",
        });
      }

      // 2. Single-pass parallel 4-question decision call
      const decStart = performance.now();
      let decision;
      try {
        decision = await backend.decide({
          objective: spec.goal.objective,
          doneCriteria: spec.goal.doneCriteria,
          antiCriteria: spec.goal.antiCriteria,
          groundingMode,
          appName: obs.appName,
          windowTitle: obs.windowTitle,
          url: obs.url,
          visibleTextExcerpt: obs.visibleText,
          recentHistory,
          actions: spec.actions,
          candidates: filteredCandidates,
          textSlots: spec.goal.textSlots,
          maskedActionIds,
          maskedPairs: maskedPairsForState,
          ...(visualFramePayload ? { visualFrame: visualFramePayload } : {}),
          timeoutMs: spec.budgets.apiTimeoutMs,
          signal: combinedSignal,
        });
      } catch (err) {
        if (err instanceof DecisionBackendTimeoutError) {
          return await finalize("escalate", `决策模型单步超时（>${spec.budgets.apiTimeoutMs}ms 熔断），已安全升级`, {
            reason: "api_timeout_circuit_breaker",
          });
        }
        if (combinedSignal.aborted) {
          return await finalize("cancelled", "动作链已取消", {
            reason: takeoverGuard.takeoverState ?? "cancelled",
            takeoverState: takeoverGuard.takeoverState ?? undefined,
          });
        }
        return await finalize("error", `决策请求失败：${err instanceof Error ? err.message : String(err)}`, {
          reason: "decision_backend_error",
        });
      }

      // Confidence + Margin Dual Gate: on-demand JPEG visual / AutoThink retry before escalating
      const needsVisualOrThinkRetry =
        !usedVisualFrame &&
        (decision.action.confidence < ACTION_CHAIN_VISUAL_FALLBACK_CONF ||
          decision.action.margin < ACTION_CHAIN_MARGIN_MIN_DELTA ||
          (decision.target.choice !== "none" &&
            (decision.target.confidence < ACTION_CHAIN_VISUAL_FALLBACK_CONF ||
              decision.target.margin < ACTION_CHAIN_MARGIN_MIN_DELTA)));

      if (needsVisualOrThinkRetry && obs.latestFrame && !combinedSignal.aborted) {
        try {
          const encoded = encodeSlotJpegForModel(obs.latestFrame, {
            maxWidth: ACTION_CHAIN_SOM_MAX_WIDTH,
            quality: ACTION_CHAIN_JPEG_QUALITY,
          });
          usedVisualFrame = true;
          counters.visualFallbacks += 1;
          decision = await backend.decide({
            objective: spec.goal.objective,
            doneCriteria: spec.goal.doneCriteria,
            antiCriteria: spec.goal.antiCriteria,
            groundingMode,
            appName: obs.appName,
            windowTitle: obs.windowTitle,
            url: obs.url,
            visibleTextExcerpt: obs.visibleText,
            recentHistory,
            actions: spec.actions,
            candidates: filteredCandidates,
            textSlots: spec.goal.textSlots,
            maskedActionIds,
            maskedPairs: maskedPairsForState,
            visualFrame: { base64: encoded.base64, mime: encoded.mime },
            thinkModeOverride: "auto",
            timeoutMs: spec.budgets.apiTimeoutMs,
            signal: combinedSignal,
          });
        } catch {
          // Keep initial decision if optional visual retry fails
        }
      }

      const decisionMs = performance.now() - decStart;

      // 3. Termination check (`done >= 0.90 && conf >= 0.85` + optional hard verifyExpect)
      const verifyOk = checkHardVerifyExpect(obs, spec.goal.verifyExpect);
      if (
        decision.doneNoul >= ACTION_CHAIN_DONE_NOUL_THRESHOLD &&
        decision.doneConfidence >= ACTION_CHAIN_DONE_CONF_THRESHOLD &&
        verifyOk
      ) {
        trace.push({
          step,
          stateHash,
          mode: groundingMode,
          candidateCount: filteredCandidates.length,
          maskedCount: maskedPairsForState.size,
          doneNoul: decision.doneNoul,
          doneConfidence: decision.doneConfidence,
          riskGate: decision.riskGate,
          chosenActionId: "done",
          chosenTargetRef: "none",
          actionConfidence: decision.action.confidence,
          actionMargin: decision.action.margin,
          targetConfidence: decision.target.confidence,
          targetMargin: decision.target.margin,
          noneProbability: decision.target.noneProbability,
          usedVisualFrame,
          zoomDepth,
          observeMs: Number(observeMs.toFixed(2)),
          decisionMs: Number(decisionMs.toFixed(2)),
          executeMs: 0,
          settleMs: 0,
          totalStepMs: Number((performance.now() - stepStart).toFixed(2)),
          stateChanged: false,
          note: "goal_verified_done",
        });
        return await finalize("done", `动作链在 ${step} 步内完成目标：${spec.goal.objective}`, {
          verified: true,
        });
      }

      // 4. `none_probability >= 0.20` OOD / Truncation / 4-Rung Waterfall Fallback!
      const targetOod =
        decision.target.noneProbability >= ACTION_CHAIN_NONE_PROB_THRESHOLD &&
        actionMap.get(decision.action.choice)?.targetMode !== "none";
      const somLowConf =
        groundingMode === "auto_som" &&
        (targetOod || decision.target.confidence < ACTION_CHAIN_SOM_CONF_FLOOR);

      if (targetOod || somLowConf) {
        // Rung 0 -> Rung 1 Auto-SoM escalation
        if (groundingMode === "ax" && obs.latestFrame && !forceRung1AutoSom) {
          forceRung1AutoSom = true;
          trace.push({
            step,
            stateHash,
            mode: groundingMode,
            candidateCount: filteredCandidates.length,
            maskedCount: maskedPairsForState.size,
            doneNoul: decision.doneNoul,
            doneConfidence: decision.doneConfidence,
            riskGate: decision.riskGate,
            chosenActionId: decision.action.choice,
            chosenTargetRef: decision.target.choice,
            actionConfidence: decision.action.confidence,
            actionMargin: decision.action.margin,
            targetConfidence: decision.target.confidence,
            targetMargin: decision.target.margin,
            noneProbability: decision.target.noneProbability,
            usedVisualFrame,
            zoomDepth,
            observeMs: Number(observeMs.toFixed(2)),
            decisionMs: Number(decisionMs.toFixed(2)),
            executeMs: 0,
            settleMs: 0,
            totalStepMs: Number((performance.now() - stepStart).toFixed(2)),
            stateChanged: false,
            note: "ood_escalate_rung0_to_rung1_auto_som",
          });
          continue;
        }

        // Rung 1 -> Rung 2 Pluggable Tier-2 pixel grounder
        if ((groundingMode === "auto_som" || forceRung1AutoSom) && deps.tier2Grounder && obs.latestFrame) {
          const encoded = encodeSlotJpegForModel(obs.latestFrame, {
            maxWidth: ACTION_CHAIN_JPEG_MAX_WIDTH,
            quality: ACTION_CHAIN_JPEG_QUALITY,
          });
          const hit = await deps.tier2Grounder.locate({
            jpegBase64: encoded.base64,
            width: obs.latestFrame.width,
            height: obs.latestFrame.height,
            geometry: obs.latestFrame.geometry,
            objective: spec.goal.objective,
            actionHint: decision.action.choice,
            signal: combinedSignal,
          });
          if (hit && hit.confidence >= ACTION_CHAIN_SOM_CONF_FLOOR) {
            const act = actionMap.get(decision.action.choice) ?? spec.actions[0]!;
            // Non-bypassable Dual-Layer Safety Gate on Tier-2 pixel grounder path (incl. point-hit AX controls)!
            const tier2SlotText = hit.text ?? (act.slotKey ? spec.goal.textSlots[act.slotKey] : act.text);
            let tier2Safety = evaluateActionSafety({
              action: act,
              policy: spec.goal.safetyPolicy,
              targetLabel: [hit.text, tier2SlotText].filter(Boolean).join(" "),
              windowTitle: obs.windowTitle,
              focusedRole: obs.focusedRole,
              secureEventInputEnabled: obs.secureEventInputEnabled,
              modelRiskGate: decision.riskGate,
            });
            if (!tier2Safety.blocked) {
              const ptTargets = collectSafetyTargetsAtPoint(
                { x: hit.xLogical, y: hit.yLogical },
                activeCandidates,
                obs.axRoots,
              );
              for (const ptTarget of ptTargets) {
                const ptVerdict = evaluateActionSafety({
                  action: act,
                  policy: spec.goal.safetyPolicy,
                  targetLabel: [ptTarget.label, hit.text].filter(Boolean).join(" "),
                  targetRole: ptTarget.role,
                  targetIsSensitive: ptTarget.isSensitive,
                  targetIsDestructive: ptTarget.isDestructive,
                  windowTitle: obs.windowTitle,
                  focusedRole: obs.focusedRole,
                  secureEventInputEnabled: obs.secureEventInputEnabled,
                  modelRiskGate: decision.riskGate,
                });
                if (ptVerdict.blocked) {
                  tier2Safety = ptVerdict;
                  break;
                }
              }
            }
            if (tier2Safety.blocked) {
              counters.safetyBlocks += 1;
              trace.push({
                step,
                stateHash,
                mode: "tier2_pixel",
                candidateCount: filteredCandidates.length,
                maskedCount: maskedPairsForState.size,
                doneNoul: decision.doneNoul,
                doneConfidence: decision.doneConfidence,
                riskGate: decision.riskGate,
                chosenActionId: act.id,
                chosenTargetRef: `pixel(${Math.round(hit.xLogical)},${Math.round(hit.yLogical)})`,
                actionConfidence: decision.action.confidence,
                actionMargin: decision.action.margin,
                targetConfidence: hit.confidence,
                targetMargin: hit.confidence,
                noneProbability: decision.target.noneProbability,
                usedVisualFrame: true,
                zoomDepth,
                observeMs: Number(observeMs.toFixed(2)),
                decisionMs: Number(decisionMs.toFixed(2)),
                executeMs: 0,
                settleMs: 0,
                totalStepMs: Number((performance.now() - stepStart).toFixed(2)),
                stateChanged: false,
                handoffReason: tier2Safety.reason,
              });
              return await finalize("handoff_required", tier2Safety.reason ?? "Tier-2 命中高风险安全门禁，已移交人工确认", {
                reason: tier2Safety.category ?? "safety_blocked",
                handoff: true,
              });
            }
            const execStart = performance.now();
            const baselineFrame = deps.driver.frameSlot.peek();
            const execRes = await deps.driver.execute({
              action: act,
              explicitPoint: { x: hit.xLogical, y: hit.yLogical },
              slotText: hit.text ?? (act.slotKey ? spec.goal.textSlots[act.slotKey] : undefined),
              expectedFocus: { pid: obs.pid, appName: obs.appName, windowId: obs.windowId },
              requireFocusMatch: spec.goal.safetyPolicy.requireWindowFocusMatch,
              takeoverGuard,
              signal: combinedSignal,
            });
            const executeMs = performance.now() - execStart;
            const settleRes = await waitForTwoPhaseFrameDiffSettle(deps.driver.frameSlot, baselineFrame, {
              ...deps.settleOptions,
              signal: combinedSignal,
            });
            if (settleRes.earlyExited) counters.earlyExitSettles += 1;
            counters.executedActions += 1;
            trace.push({
              step,
              stateHash,
              mode: "tier2_pixel",
              candidateCount: filteredCandidates.length,
              maskedCount: maskedPairsForState.size,
              doneNoul: decision.doneNoul,
              doneConfidence: decision.doneConfidence,
              riskGate: decision.riskGate,
              chosenActionId: act.id,
              chosenTargetRef: `pixel(${Math.round(hit.xLogical)},${Math.round(hit.yLogical)})`,
              actionConfidence: decision.action.confidence,
              actionMargin: decision.action.margin,
              targetConfidence: hit.confidence,
              targetMargin: hit.confidence,
              noneProbability: decision.target.noneProbability,
              usedVisualFrame: true,
              zoomDepth,
              observeMs: Number(observeMs.toFixed(2)),
              decisionMs: Number(decisionMs.toFixed(2)),
              executeMs: Number(executeMs.toFixed(2)),
              settleMs: Number(settleRes.elapsedMs.toFixed(2)),
              totalStepMs: Number((performance.now() - stepStart).toFixed(2)),
              stateChanged: execRes.ok,
              frameDiffEarlyExit: settleRes.earlyExited,
              note: `tier2_grounder:${deps.tier2Grounder.name}`,
            });
            lastExecutedStateHash = stateHash;
            lastExecutedPairKey = `${act.id}::tier2`;
            recentHistory.push(`${act.id}@tier2(${Math.round(hit.xLogical)},${Math.round(hit.yLogical)})`);
            continue;
          }
        }

        // Rung 1 -> Rung 3 6x4 coarse crop + local Auto-SoM snap (if no Tier-2 grounder)
        if (groundingMode === "auto_som" && obs.latestFrame && !forceRung3CoarseGrid) {
          forceRung3CoarseGrid = true;
          trace.push({
            step,
            stateHash,
            mode: groundingMode,
            candidateCount: filteredCandidates.length,
            maskedCount: maskedPairsForState.size,
            doneNoul: decision.doneNoul,
            doneConfidence: decision.doneConfidence,
            riskGate: decision.riskGate,
            chosenActionId: decision.action.choice,
            chosenTargetRef: decision.target.choice,
            actionConfidence: decision.action.confidence,
            actionMargin: decision.action.margin,
            targetConfidence: decision.target.confidence,
            targetMargin: decision.target.margin,
            noneProbability: decision.target.noneProbability,
            usedVisualFrame,
            zoomDepth,
            observeMs: Number(observeMs.toFixed(2)),
            decisionMs: Number(decisionMs.toFixed(2)),
            executeMs: 0,
            settleMs: 0,
            totalStepMs: Number((performance.now() - stepStart).toFixed(2)),
            stateChanged: false,
            note: "ood_escalate_rung1_to_rung3_coarse_grid",
          });
          continue;
        }

        // Already exhausted visual fallbacks -> clean OOD escalation (never blind-scroll!)
        trace.push({
          step,
          stateHash,
          mode: groundingMode,
          candidateCount: filteredCandidates.length,
          maskedCount: maskedPairsForState.size,
          doneNoul: decision.doneNoul,
          doneConfidence: decision.doneConfidence,
          riskGate: decision.riskGate,
          chosenActionId: decision.action.choice,
          chosenTargetRef: decision.target.choice,
          actionConfidence: decision.action.confidence,
          actionMargin: decision.action.margin,
          targetConfidence: decision.target.confidence,
          targetMargin: decision.target.margin,
          noneProbability: decision.target.noneProbability,
          usedVisualFrame,
          zoomDepth,
          observeMs: Number(observeMs.toFixed(2)),
          decisionMs: Number(decisionMs.toFixed(2)),
          executeMs: 0,
          settleMs: 0,
          totalStepMs: Number((performance.now() - stepStart).toFixed(2)),
          stateChanged: false,
          escalatedReason: "ood_none_probability_threshold",
        });
        return await finalize(
          "escalate",
          `目标控件缺失或越界（none_probability=${decision.target.noneProbability.toFixed(2)} >= ${ACTION_CHAIN_NONE_PROB_THRESHOLD}），已停止盲滚并升级`,
          { reason: "ood_none_probability_threshold" },
        );
      }

      // 5. Resolve chosen action & target candidate
      const chosenAction = actionMap.get(decision.action.choice);
      if (!chosenAction) {
        return await finalize("escalate", `决策返回未知动作 "${decision.action.choice}"，已升级`, {
          reason: "unknown_action_id",
        });
      }
      const chosenCandidate = filteredCandidates.find((c) => c.ref === decision.target.choice);

      // Low-confidence / low-margin streak watchdog
      const isLowConf =
        decision.action.confidence < spec.budgets.confEscalateFloor ||
        decision.action.margin < ACTION_CHAIN_MARGIN_MIN_DELTA ||
        (chosenAction.targetMode !== "none" &&
          decision.target.choice !== "none" &&
          (decision.target.confidence < spec.budgets.confEscalateFloor ||
            decision.target.margin < ACTION_CHAIN_MARGIN_MIN_DELTA));
      if (isLowConf) {
        lowConfStreak += 1;
        if (lowConfStreak >= ACTION_CHAIN_LOW_CONF_STREAK_LIMIT) {
          trace.push({
            step,
            stateHash,
            mode: groundingMode,
            candidateCount: filteredCandidates.length,
            maskedCount: maskedPairsForState.size,
            doneNoul: decision.doneNoul,
            doneConfidence: decision.doneConfidence,
            riskGate: decision.riskGate,
            chosenActionId: chosenAction.id,
            chosenTargetRef: decision.target.choice,
            actionConfidence: decision.action.confidence,
            actionMargin: decision.action.margin,
            targetConfidence: decision.target.confidence,
            targetMargin: decision.target.margin,
            noneProbability: decision.target.noneProbability,
            usedVisualFrame,
            zoomDepth,
            observeMs: Number(observeMs.toFixed(2)),
            decisionMs: Number(decisionMs.toFixed(2)),
            executeMs: 0,
            settleMs: 0,
            totalStepMs: Number((performance.now() - stepStart).toFixed(2)),
            stateChanged: false,
            escalatedReason: "low_confidence_or_margin_streak",
          });
          return await finalize("escalate", "连续低置信度/低边际决策，已安全升级交由高层模型接管", {
            reason: "low_confidence_or_margin_streak",
          });
        }
      } else {
        lowConfStreak = 0;
      }

      // 6. Rung 3 coarse 6x4 cell zoom -> switches straight into local cropped Rung 1 Auto-SoM!
      if (
        (chosenAction.kind === "desktop_zoom_region" || groundingMode === "coarse_grid_snap") &&
        rung3Cells
      ) {
        const cell = rung3Cells.find((c) => c.ref === decision.target.choice);
        if (cell) {
          activeZoomRegion = cell.region;
          zoomDepth += 1;
          forceRung3CoarseGrid = false;
          forceRung1AutoSom = true;
          counters.gridZooms += 1;
          trace.push({
            step,
            stateHash,
            mode: "coarse_grid_snap",
            candidateCount: filteredCandidates.length,
            maskedCount: maskedPairsForState.size,
            doneNoul: decision.doneNoul,
            doneConfidence: decision.doneConfidence,
            riskGate: decision.riskGate,
            chosenActionId: chosenAction.id,
            chosenTargetRef: cell.ref,
            actionConfidence: decision.action.confidence,
            actionMargin: decision.action.margin,
            targetConfidence: decision.target.confidence,
            targetMargin: decision.target.margin,
            noneProbability: decision.target.noneProbability,
            usedVisualFrame,
            zoomDepth,
            observeMs: Number(observeMs.toFixed(2)),
            decisionMs: Number(decisionMs.toFixed(2)),
            executeMs: 0,
            settleMs: 0,
            totalStepMs: Number((performance.now() - stepStart).toFixed(2)),
            stateChanged: true,
            note: `zoom_to_${cell.label}_local_auto_som`,
          });
          recentHistory.push(`zoom(${cell.label})`);
          continue;
        }
      }

      // Resolve slot text & expand microBatch BEFORE safety gate so inline text/points and wrapped sub-actions NEVER bypass safety!
      const chosenSlotKey =
        chosenAction.slotKey ??
        decision.slotKey?.choice ??
        Object.keys(spec.goal.textSlots)[0];
      const slotText =
        chosenSlotKey && spec.goal.textSlots[chosenSlotKey] !== undefined
          ? spec.goal.textSlots[chosenSlotKey]
          : chosenAction.text;

      const microExpansion =
        chosenAction.microBatch && chosenAction.microBatch.length > 0
          ? expandMicroBatchWithRefs(chosenAction, actionMap)
          : null;

      // 7. Non-bypassable Dual-Layer Safety Gate (HARD BEFORE ANY EXECUTION!)
      let safety = evaluateActionSafety({
        action: chosenAction,
        policy: spec.goal.safetyPolicy,
        targetLabel: [chosenCandidate?.label, slotText, chosenAction.url, chosenAction.appName].filter(Boolean).join(" "),
        targetRole: chosenCandidate?.role,
        targetIsSensitive: chosenCandidate?.isSensitive,
        targetIsDestructive: chosenCandidate?.isDestructive,
        windowTitle: obs.windowTitle,
        focusedRole: obs.focusedRole,
        secureEventInputEnabled: obs.secureEventInputEnabled,
        modelRiskGate: decision.riskGate,
      });

      // Also check explicit point on single chosenAction against sensitive/destructive controls
      if (!safety.blocked && chosenAction.point) {
        for (const ptTarget of collectSafetyTargetsAtPoint(chosenAction.point, activeCandidates, obs.axRoots)) {
          const ptVerdict = evaluateActionSafety({
            action: chosenAction,
            policy: spec.goal.safetyPolicy,
            targetLabel: [ptTarget.label, slotText].filter(Boolean).join(" "),
            targetRole: ptTarget.role,
            targetIsSensitive: ptTarget.isSensitive,
            targetIsDestructive: ptTarget.isDestructive,
            windowTitle: obs.windowTitle,
            focusedRole: obs.focusedRole,
            secureEventInputEnabled: obs.secureEventInputEnabled,
            modelRiskGate: decision.riskGate,
          });
          if (ptVerdict.blocked) {
            safety = ptVerdict;
            break;
          }
        }
      }

      if (!safety.blocked && microExpansion) {
        for (const subAct of microExpansion.referencedActions) {
          const subVerdict = evaluateActionSafety({
            action: subAct,
            policy: spec.goal.safetyPolicy,
            targetLabel: [chosenCandidate?.label, subAct.text, slotText].filter(Boolean).join(" "),
            targetRole: chosenCandidate?.role,
            targetIsSensitive: chosenCandidate?.isSensitive,
            targetIsDestructive: chosenCandidate?.isDestructive,
            windowTitle: obs.windowTitle,
            focusedRole: obs.focusedRole,
            secureEventInputEnabled: obs.secureEventInputEnabled,
            modelRiskGate: decision.riskGate,
          });
          if (subVerdict.blocked) {
            safety = subVerdict;
            break;
          }
        }
      }

      if (!safety.blocked && microExpansion) {
        for (const ms of microExpansion.steps) {
          const stepText =
            ms.slotKey && spec.goal.textSlots[ms.slotKey] !== undefined
              ? spec.goal.textSlots[ms.slotKey]
              : ms.text;
          const refTarget = ms.refId
            ? (filteredCandidates.find((c) => c.ref === ms.refId) ??
              activeCandidates.find((c) => c.ref === ms.refId))
            : undefined;
          const stepTargets: PointSafetyTarget[] = [];
          if (refTarget) {
            stepTargets.push({
              label: refTarget.label,
              role: refTarget.role,
              isSensitive: refTarget.isSensitive,
              isDestructive: refTarget.isDestructive,
            });
          }
          if (ms.point) {
            stepTargets.push(...collectSafetyTargetsAtPoint(ms.point, activeCandidates, obs.axRoots));
          }
          const inlinePayloadLabel = [stepText, ms.url, ms.appName].filter(Boolean).join(" ");
          if (stepTargets.length === 0) {
            // Inline step with no refId/point hit (e.g. desktop_type with dangerous text like `rm -rf /`):
            // MUST still be evaluated by evaluateActionSafety!
            const inlineVerdict = evaluateActionSafety({
              action: chosenAction,
              policy: spec.goal.safetyPolicy,
              targetLabel: inlinePayloadLabel,
              windowTitle: obs.windowTitle,
              focusedRole: obs.focusedRole,
              secureEventInputEnabled: obs.secureEventInputEnabled,
              modelRiskGate: decision.riskGate,
            });
            if (inlineVerdict.blocked) {
              safety = inlineVerdict;
              break;
            }
          } else {
            for (const st of stepTargets) {
              const subVerdict = evaluateActionSafety({
                action: chosenAction,
                policy: spec.goal.safetyPolicy,
                targetLabel: [st.label, inlinePayloadLabel].filter(Boolean).join(" "),
                targetRole: st.role,
                targetIsSensitive: st.isSensitive,
                targetIsDestructive: st.isDestructive,
                windowTitle: obs.windowTitle,
                focusedRole: obs.focusedRole,
                secureEventInputEnabled: obs.secureEventInputEnabled,
                modelRiskGate: decision.riskGate,
              });
              if (subVerdict.blocked) {
                safety = subVerdict;
                break;
              }
            }
            if (safety.blocked) break;
          }
        }
      }

      if (safety.blocked) {
        counters.safetyBlocks += 1;
        trace.push({
          step,
          stateHash,
          mode: groundingMode,
          candidateCount: filteredCandidates.length,
          maskedCount: maskedPairsForState.size,
          doneNoul: decision.doneNoul,
          doneConfidence: decision.doneConfidence,
          riskGate: decision.riskGate,
          chosenActionId: chosenAction.id,
          chosenTargetRef: decision.target.choice,
          actionConfidence: decision.action.confidence,
          actionMargin: decision.action.margin,
          targetConfidence: decision.target.confidence,
          targetMargin: decision.target.margin,
          noneProbability: decision.target.noneProbability,
          usedVisualFrame,
          zoomDepth,
          observeMs: Number(observeMs.toFixed(2)),
          decisionMs: Number(decisionMs.toFixed(2)),
          executeMs: 0,
          settleMs: 0,
          totalStepMs: Number((performance.now() - stepStart).toFixed(2)),
          stateChanged: false,
          handoffReason: safety.reason,
        });
        return await finalize("handoff_required", safety.reason ?? "命中高风险安全门禁，已移交人工确认", {
          reason: safety.category ?? "safety_blocked",
          handoff: true,
        });
      }

      // 8. Check if this `(action, target)` pair is already masked on this state (oscillation/stall loop break)
      const pairKey = `${chosenAction.id}::${chosenCandidate?.ref ?? "none"}`;
      if (maskedPairsForState.has(pairKey)) {
        trace.push({
          step,
          stateHash,
          mode: groundingMode,
          candidateCount: filteredCandidates.length,
          maskedCount: maskedPairsForState.size,
          doneNoul: decision.doneNoul,
          doneConfidence: decision.doneConfidence,
          riskGate: decision.riskGate,
          chosenActionId: chosenAction.id,
          chosenTargetRef: chosenCandidate?.ref ?? "none",
          actionConfidence: decision.action.confidence,
          actionMargin: decision.action.margin,
          targetConfidence: decision.target.confidence,
          targetMargin: decision.target.margin,
          noneProbability: decision.target.noneProbability,
          usedVisualFrame,
          zoomDepth,
          observeMs: Number(observeMs.toFixed(2)),
          decisionMs: Number(decisionMs.toFixed(2)),
          executeMs: 0,
          settleMs: 0,
          totalStepMs: Number((performance.now() - stepStart).toFixed(2)),
          stateChanged: false,
          escalatedReason: "masked_pair_cycle_detected",
        });
        return await finalize("escalate", `检测到重复无效动作环 (${pairKey})，已及时中止并升级`, {
          reason: "masked_pair_cycle_detected",
        });
      }

      // 9. Execute action (or atomic microBatch) + 2-Phase trimmedMAD Frame-Diff Early Exit
      const expandedMicroSteps =
        microExpansion && microExpansion.steps.length > 0
          ? microExpansion.steps.map((ms) => {
              const refCand = ms.refId
                ? (filteredCandidates.find((c) => c.ref === ms.refId) ??
                  activeCandidates.find((c) => c.ref === ms.refId))
                : undefined;
              return {
                ...ms,
                ...(!ms.point && refCand ? { point: refCand.center } : {}),
                ...(ms.slotKey && spec.goal.textSlots[ms.slotKey] !== undefined
                  ? { text: spec.goal.textSlots[ms.slotKey] }
                  : {}),
              };
            })
          : undefined;

      const baselineFrame = deps.driver.frameSlot.peek();
      const baselineFocusSig = obs.focusedElementSig;
      const execStart = performance.now();
      const execRes = await deps.driver.execute({
        action: chosenAction,
        targetCandidate: chosenCandidate,
        slotText,
        expectedFocus: { pid: obs.pid, appName: obs.appName, windowId: obs.windowId },
        requireFocusMatch: spec.goal.safetyPolicy.requireWindowFocusMatch,
        takeoverGuard,
        signal: combinedSignal,
        expandedMicroSteps,
      });
      const executeMs = performance.now() - execStart;

      if (takeoverGuard.takeoverState === "ABORTED_BY_HUMAN" || combinedSignal.aborted) {
        return await finalize("cancelled", takeoverGuard.takeoverReason ?? "动作执行中触发人工急停", {
          reason: takeoverGuard.takeoverState ?? "cancelled",
          takeoverState: takeoverGuard.takeoverState ?? undefined,
        });
      }
      if (takeoverGuard.takeoverState === "PAUSED_BY_HUMAN") {
        return await finalize("handoff_required", takeoverGuard.takeoverReason ?? "执行中检测到人工接管鼠标（Mouse Wins）", {
          reason: "PAUSED_BY_HUMAN",
          handoff: true,
          takeoverState: "PAUSED_BY_HUMAN",
        });
      }
      if (execRes.secureInputBlocked) {
        counters.safetyBlocks += 1;
        return await finalize("handoff_required", "执行前检测到系统安全输入模式，已硬拦截并转交人工", {
          reason: "secure_input_active",
          handoff: true,
        });
      }
      if (execRes.focusBlocked) {
        return await finalize("escalate", "目标窗口失焦且无法安全重激活，已拦截输入（0 字符泄漏）", {
          reason: "focus_drift_blocked",
        });
      }

      counters.executedActions += 1;
      if (expandedMicroSteps && expandedMicroSteps.length > 1) {
        counters.microBatchSubStepsExecuted += execRes.subStepsExecuted;
      }

      // Reset temporary zoom region after clicking inside zoomed Auto-SoM crop so next step re-evaluates cleanly
      if (activeZoomRegion && groundingMode === "auto_som") {
        activeZoomRegion = null;
        forceRung1AutoSom = false;
      }

      const settleRes = await waitForTwoPhaseFrameDiffSettle(deps.driver.frameSlot, baselineFrame, {
        ...deps.settleOptions,
        isAppLaunch: Boolean(execRes.usedAppLaunchSettle || chosenAction.kind === "desktop_focus_app"),
        hasFocusChanged: async () => {
          if (!baselineFocusSig) return false;
          const nextFocus = await deps.driver.getFocusState().catch(() => null);
          return Boolean(nextFocus?.focusedElementSig && nextFocus.focusedElementSig !== baselineFocusSig);
        },
        signal: combinedSignal,
      });
      if (settleRes.earlyExited) counters.earlyExitSettles += 1;

      lastExecutedStateHash = stateHash;
      lastExecutedPairKey = pairKey;
      recentHistory.push(`${chosenAction.id}(${chosenCandidate?.ref ?? "none"})`);

      trace.push({
        step,
        stateHash,
        mode: groundingMode,
        candidateCount: filteredCandidates.length,
        maskedCount: maskedPairsForState.size,
        doneNoul: decision.doneNoul,
        doneConfidence: decision.doneConfidence,
        riskGate: decision.riskGate,
        chosenActionId: chosenAction.id,
        chosenTargetRef: chosenCandidate?.ref ?? "none",
        ...(chosenSlotKey ? { chosenSlotKey } : {}),
        actionConfidence: decision.action.confidence,
        actionMargin: decision.action.margin,
        targetConfidence: decision.target.confidence,
        targetMargin: decision.target.margin,
        noneProbability: decision.target.noneProbability,
        usedVisualFrame,
        zoomDepth,
        observeMs: Number(observeMs.toFixed(2)),
        decisionMs: Number(decisionMs.toFixed(2)),
        executeMs: Number(executeMs.toFixed(2)),
        settleMs: Number(settleRes.elapsedMs.toFixed(2)),
        totalStepMs: Number((performance.now() - stepStart).toFixed(2)),
        stateChanged: settleRes.changed || execRes.ok,
        frameDiffEarlyExit: settleRes.earlyExited,
        ...(execRes.note ? { note: execRes.note } : {}),
      });
    }

    return await finalize(
      "budget_exhausted",
      `已达最大步数预算 (${spec.budgets.maxSteps} 步) 仍未确认完成`,
      { reason: "max_steps_reached" },
    );
  } catch (err) {
    return await finalize("error", `动作链执行异常：${err instanceof Error ? err.message : String(err)}`, {
      reason: "unhandled_executor_error",
    });
  }
}
