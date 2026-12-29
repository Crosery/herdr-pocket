import { DESKTOP_CHAIN_HINT } from "./actionChainRoute.ts";
/**
 * Domain-agnostic Adaptive Strategy & Proactive Resourcefulness Engine.
 *
 * Detects low-progress interactive/tool streaks, single-step action+screenshot churn,
 * and repeated oscillation patterns, responding with a principled two-stage escalation:
 * - Stage 1 (`strategy_pivot`): injects a concise metacognitive checkpoint urging the
 *   assistant to step back, consult external/local knowledge tools (`web_search`,
 *   `fetch_webpage`, `recall_memories`, `read_file`, etc.), or switch execution/observation
 *   methods WITHOUT cutting the turn budget (`shouldHardBreak = false`).
 * - Stage 2 (`hard_stall_break`): engages ONLY if low progress or oscillation persists
 *   AFTER a Stage-1 pivot, cleanly capping remaining rounds so stuck loops cannot spin
 *   indefinitely.
 */
import { createHash } from "node:crypto";

// ---------------------------------------------------------------------------
// Centralized Semantic Constants (zero scattered magic numbers)
// ---------------------------------------------------------------------------

/** Consecutive low-progress interactive or failing tool rounds before triggering a Stage-1 strategy pivot. */
export const ADAPTIVE_LOW_PROGRESS_PIVOT_ROUNDS = 5;

/** Additional consecutive low-progress rounds AFTER a Stage-1 pivot before engaging the Stage-2 stall breaker. */
export const ADAPTIVE_POST_PIVOT_BREAK_ROUNDS = 4;

/** Consecutive single-step interactive-act / separate-screenshot churn rounds before suggesting batching. */
export const SINGLE_STEP_CHURN_NUDGE_ROUNDS = 4;

/** Hex prefix length of SHA-256 content hashes used for deterministic readable-content diff checks. */
const READABLE_CONTENT_HASH_HEX_LEN = 16;

/** Max characters retained per extracted surface signature (URL/title/app/window). */
const SURFACE_SIGNATURE_MAX_CHARS = 240;

/** Interactive UI/browser/desktop execution tools monitored for low-progress and single-step churn. */
export const ADAPTIVE_INTERACTIVE_TOOLS: ReadonlySet<string> = new Set([
  "browser_act",
  "browser_run",
  "computer_act",
  "run_action_chain",
]);

/** Knowledge-gathering & research tools indicating deliberate stepping back to gather information. */
export const ADAPTIVE_KNOWLEDGE_TOOLS: ReadonlySet<string> = new Set([
  "web_search",
  "fetch_webpage",
  "recall_memories",
  "read_file",
  "list_files",
  "search_sessions",
  "read_session",
  "inspect_workspace",
  "read_logs",
]);

/** Single-step browser operations that indicate unbatched churn when alternated with separate screenshots. */
const SINGLE_STEP_BROWSER_ACTION_OPS: ReadonlySet<string> = new Set([
  "click",
  "dblclick",
  "press",
  "key_down",
  "key_up",
  "fill",
  "type",
  "select",
  "scroll",
  "drag",
  "hover",
  "mouse_move",
  "mouse_down",
  "mouse_up",
]);

/** Single-step desktop OpenCU operations that indicate unbatched churn when alternated with separate captures. */
const SINGLE_STEP_COMPUTER_ACTION_TOOLS: ReadonlySet<string> = new Set([
  "click",
  "press_key",
  "type_text",
  "paste",
  "drag",
  "scroll",
  "set_value",
  "select_text",
]);

/** Separate visual capture / inspection ops counted as the observation half of act -> screenshot churn. */
const SEPARATE_CAPTURE_BROWSER_OPS: ReadonlySet<string> = new Set(["screenshot"]);
const SEPARATE_CAPTURE_COMPUTER_TOOLS: ReadonlySet<string> = new Set([
  "screenshot",
  "capture",
  "get_screen_state",
  "get_app_state",
  "observe",
]);

const NO_VISIBLE_EFFECT_RE = /visualDiff=changed:false|relevant:false|\bno_visible_effect\b/i;
const VISUAL_CHANGED_RE = /visualDiff=changed:true[^\n]*relevant:true/i;
const VERIFIED_SATISFIED_RE = /\bverified=satisfied\b/i;
const VERIFIED_FAILED_RE = /\bverified=failed\b/i;
const EXPLICIT_OK_FALSE_RE = /\bok=false\b/i;
const SURFACE_FIELD_RE = /^(?:url|URL|title|Title|app|window|screen)\s*[:=]\s*(.+)$/gm;
const READABLE_CONTENT_MARKER_RE = /\[Readable Content\]([\s\S]*)/i;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type AdaptivePivotStage = 0 | 1 | 2;

export interface AdaptiveToolCallRecord {
  name: string;
  input: Record<string, unknown>;
  out: string;
  isError: boolean;
}

export interface AdaptiveRoundObservation {
  round: number;
  calls: readonly AdaptiveToolCallRecord[];
  /** True when the caller's oscillation detector flagged an identical streak or periodic loop on this round. */
  oscillating: boolean;
  oscillationKind?: "none" | "identical_streak" | "periodic_loop";
  oscillationPeriod?: number;
}

export type AdaptiveDecisionReason =
  | "progress"
  | "knowledge_reframe"
  | "nominal"
  | "batch_efficiency_nudge"
  | "stage1_low_progress_pivot"
  | "stage1_oscillation_pivot"
  | "stage2_post_pivot_stall"
  | "stage2_post_pivot_oscillation";

export interface AdaptiveStrategyDecision {
  stage: AdaptivePivotStage;
  /** True ONLY on Stage 2 (`hard_stall_break`): caller sets `stagnated = true` and caps remaining rounds. */
  shouldHardBreak: boolean;
  triggeredStage1Pivot: boolean;
  triggeredStage2Break: boolean;
  emittedBatchNudge: boolean;
  nudges: string[];
  reason: AdaptiveDecisionReason;
}

export interface AdaptiveStrategySnapshot {
  pivotStage: AdaptivePivotStage;
  consecutiveLowProgressRounds: number;
  postPivotLowProgressRounds: number;
  singleStepChurnRounds: number;
  usedKnowledgeTools: string[];
  stage1PivotCount: number;
  batchNudgeCount: number;
}

export interface AdaptiveStrategyOptions {
  preferDesktopChain?: boolean;
  lowProgressPivotRounds?: number;
  postPivotBreakRounds?: number;
  singleStepChurnNudgeRounds?: number;
  /** Available tool names in the current turn so Stage-1 hints mention only genuinely callable tools. */
  availableTools?: ReadonlySet<string> | readonly string[];
}

// ---------------------------------------------------------------------------
// Pure Signal Helpers
// ---------------------------------------------------------------------------

function extractSurfaceSignature(outputs: readonly string[]): string | null {
  const fields: string[] = [];
  for (const out of outputs) {
    if (!out) continue;
    SURFACE_FIELD_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = SURFACE_FIELD_RE.exec(out)) !== null) {
      const clean = m[0].trim();
      if (clean) fields.push(clean);
    }
  }
  if (fields.length === 0) return null;
  return fields.join(" | ").slice(0, SURFACE_SIGNATURE_MAX_CHARS);
}

function extractReadableContentHash(outputs: readonly string[]): string | null {
  const chunks: string[] = [];
  for (const out of outputs) {
    if (!out) continue;
    const m = READABLE_CONTENT_MARKER_RE.exec(out);
    if (m?.[1]) {
      const trimmed = m[1].trim();
      if (trimmed) chunks.push(trimmed);
    }
  }
  if (chunks.length === 0) return null;
  return createHash("sha256")
    .update(chunks.join("\n"))
    .digest("hex")
    .slice(0, READABLE_CONTENT_HASH_HEX_LEN);
}

function classifySingleStepChurnRole(
  calls: readonly AdaptiveToolCallRecord[],
): "action" | "capture" | "batched" | "other" {
  if (calls.length === 0) return "other";
  for (const call of calls) {
    if (call.name === "run_action_chain") return "batched";
    if (call.name === "browser_act") {
      const op = typeof call.input.op === "string" ? call.input.op : "";
      if (op === "batch" || call.input.screenshotAfter === true || call.input.snapshotAfter === true) {
        return "batched";
      }
    }
    if (call.name === "computer_act") {
      const tool = typeof call.input.tool === "string" ? call.input.tool : "";
      if (tool === "run_actions") return "batched";
    }
  }
  if (calls.length > 1) return "batched";
  const single = calls[0]!;
  if (single.name === "browser_act") {
    const op = typeof single.input.op === "string" ? single.input.op : "";
    if (SINGLE_STEP_BROWSER_ACTION_OPS.has(op)) return "action";
    if (SEPARATE_CAPTURE_BROWSER_OPS.has(op)) return "capture";
  }
  if (single.name === "computer_act") {
    const tool = typeof single.input.tool === "string" ? single.input.tool : "";
    if (SINGLE_STEP_COMPUTER_ACTION_TOOLS.has(tool)) return "action";
    if (SEPARATE_CAPTURE_COMPUTER_TOOLS.has(tool)) return "capture";
  }
  return "other";
}

function normalizePositiveThreshold(value: number | undefined, fallback: number): number {
  if (typeof value === "number" && Number.isFinite(value) && value >= 1) {
    return Math.floor(value);
  }
  return fallback;
}

// ---------------------------------------------------------------------------
// AdaptiveStrategyTracker
// ---------------------------------------------------------------------------

/**
 * Pure, deterministic, domain-agnostic turn-level adaptive strategy tracker.
 *
 * Tracks consecutive low-progress rounds, single-step action+screenshot churn,
 * knowledge-tool usage, and two-stage escalation (`0 -> 1 -> 2`) so the assistant
 * proactively pivots strategy on unfamiliar interfaces/errors instead of burning
 * rounds blindly or getting prematurely killed on the first hiccup.
 */
export class AdaptiveStrategyTracker {
  private readonly lowProgressPivotRounds: number;
  private readonly postPivotBreakRounds: number;
  private readonly singleStepChurnNudgeRounds: number;
  private readonly availableTools: ReadonlySet<string> | null;

  private maySuggestChain: boolean;
  private pivotStage: AdaptivePivotStage = 0;
  private consecutiveLowProgressRounds = 0;
  private postPivotLowProgressRounds = 0;
  private singleStepChurnRounds = 0;
  private churnSawAction = false;
  private churnSawCapture = false;
  private readonly usedKnowledgeTools = new Set<string>();
  private stage1PivotCount = 0;
  private batchNudgeCount = 0;
  private lastSurfaceSignature: string | null = null;
  private lastReadableHash: string | null = null;

  constructor(opts: AdaptiveStrategyOptions = {}) {
    this.lowProgressPivotRounds = normalizePositiveThreshold(
      opts.lowProgressPivotRounds,
      ADAPTIVE_LOW_PROGRESS_PIVOT_ROUNDS,
    );
    this.postPivotBreakRounds = normalizePositiveThreshold(
      opts.postPivotBreakRounds,
      ADAPTIVE_POST_PIVOT_BREAK_ROUNDS,
    );
    this.singleStepChurnNudgeRounds = normalizePositiveThreshold(
      opts.singleStepChurnNudgeRounds,
      SINGLE_STEP_CHURN_NUDGE_ROUNDS,
    );
    this.availableTools = opts.availableTools ? new Set(opts.availableTools) : null;
    this.maySuggestChain = opts.preferDesktopChain === true && !!this.availableTools?.has("run_action_chain");
  }

  private hasTool(name: string): boolean {
    return this.availableTools === null || this.availableTools.has(name);
  }

  snapshot(): AdaptiveStrategySnapshot {
    return {
      pivotStage: this.pivotStage,
      consecutiveLowProgressRounds: this.consecutiveLowProgressRounds,
      postPivotLowProgressRounds: this.postPivotLowProgressRounds,
      singleStepChurnRounds: this.singleStepChurnRounds,
      usedKnowledgeTools: [...this.usedKnowledgeTools],
      stage1PivotCount: this.stage1PivotCount,
      batchNudgeCount: this.batchNudgeCount,
    };
  }

  private buildStage1Nudge(obs: AdaptiveRoundObservation, isErrorStreak: boolean): string {
    const lead = obs.oscillating
      ? obs.oscillationKind === "periodic_loop"
        ? `检测到周期性原地循环（周期=${obs.oscillationPeriod ?? 2}）`
        : "同样的操作已连续重复 3 次"
      : isErrorStreak
        ? `已连续 ${this.consecutiveLowProgressRounds} 轮工具调用报错或未成功`
        : `已连续 ${this.consecutiveLowProgressRounds} 轮交互未看到明确状态推进`;

    const researchOptions: string[] = [];
    if (this.hasTool("web_search") && !this.usedKnowledgeTools.has("web_search")) {
      researchOptions.push(
        this.hasTool("fetch_webpage") ? "web_search / fetch_webpage" : "web_search",
      );
    } else if (this.hasTool("fetch_webpage") && !this.usedKnowledgeTools.has("fetch_webpage")) {
      researchOptions.push("fetch_webpage");
    }
    if (this.hasTool("recall_memories") && !this.usedKnowledgeTools.has("recall_memories")) {
      researchOptions.push("recall_memories");
    }
    if (this.hasTool("read_logs") && isErrorStreak) {
      researchOptions.push("read_logs");
    }
    if (this.hasTool("read_file") && !this.usedKnowledgeTools.has("read_file")) {
      researchOptions.push("read_file");
    }

    const researchHint =
      researchOptions.length > 0
        ? `如果你对当前界面、工具规则、参数或报错不熟悉，先退一步主动调用 ${researchOptions.join("、")} 查阅文档、说明或排查思路，不要继续盲目试错；`
        : "先退一步复盘已有线索和上下文，不要继续沿用同样的盲试思路；";

    const methodOptions: string[] = [];
    if (this.hasTool("browser_act")) {
      methodOptions.push("用 batch 合并步骤并附带 screenshotAfter/snapshotAfter、改用 visual_tags/snapshot 重新定位");
    }
    if (this.hasTool("computer_act")) {
      methodOptions.push("改用 run_actions 合并操作或重新检查窗口焦点与控件树");
    }
    methodOptions.push("尝试完全不同的替代路径");

    return `（策略切换检查点：${lead}。当前仍保留完整回合预算，请立刻换思路：${researchHint}同时切换观察或执行方式（${methodOptions.join("，或")}）。）`;
  }

  private buildStage2Nudge(obs: AdaptiveRoundObservation): string {
    if (obs.oscillating) {
      return obs.oscillationKind === "periodic_loop"
        ? `（策略切换后仍检测到周期性原地循环（周期=${obs.oscillationPeriod ?? 2}），状态无进展；请停止重复操作，总结已核实的阻塞点与尝试过的方案，或调用 handoff 移交人工。）`
        : "（策略切换后同样的操作仍连续重复，停止原地循环；请直接总结已核实的阻塞原因与尝试结果，或调用 handoff 移交人工。）";
    }
    return `（策略切换后又连续 ${this.postPivotLowProgressRounds} 轮未见有效进展；请停止继续试错，简明总结当前核实到的阻塞点与已尝试的路径，或在需要人工介入时调用 handoff。）`;
  }

  private buildBatchEfficiencyNudge(): string {
    return "（效率提示：检测到连续单步操作与单独截屏往返；多步连续操作请优先用 batch / run_actions 一次合并执行并附带 screenshotAfter: true 或 snapshotAfter: true，减少无效轮次。）";
  }

  observeRound(obs: AdaptiveRoundObservation): AdaptiveStrategyDecision {
    const calls = obs.calls;
    const nudges: string[] = [];
    let emittedBatchNudge = false;

    // Nudge once at the first successful desktop observation, not after a stall.
    // Never retry a chain after a handoff, decline, escalation or failed attempt.
    if (calls.some(c => c.name === "run_action_chain")) this.maySuggestChain = false;
    if (this.maySuggestChain && calls.length === 1) {
      const call = calls[0]!;
      if (call.name === "computer_act" && (!call.input.target || call.input.target === "host") &&
          (call.input.tool === "get_app_state" || call.input.tool === "activate_app") &&
          !call.isError && /^sessionId=\S+ ok=true [^\n]*ownership=agentWorking\b/.test(call.out) &&
          !/consentPending|HANDOFF|TAKEN_OVER|USER_STOPPED|STOPPED_BY_PERSON/.test(call.out)) {
        nudges.push(DESKTOP_CHAIN_HINT);
        this.maySuggestChain = false;
      }
    }
    const outputs = calls.map((c) => c.out);
    const hasInteractive = calls.some((c) => ADAPTIVE_INTERACTIVE_TOOLS.has(c.name));
    const knowledgeCalls = calls.filter((c) => ADAPTIVE_KNOWLEDGE_TOOLS.has(c.name));
    const hasKnowledgeSuccess = knowledgeCalls.some((c) => !c.isError && !EXPLICIT_OK_FALSE_RE.test(c.out));
    for (const kc of knowledgeCalls) {
      this.usedKnowledgeTools.add(kc.name);
    }

    // 1. Track single-step act -> screenshot churn
    const churnRole = classifySingleStepChurnRole(calls);
    if (churnRole === "batched") {
      this.singleStepChurnRounds = 0;
      this.churnSawAction = false;
      this.churnSawCapture = false;
    } else if (churnRole === "action" || churnRole === "capture") {
      this.singleStepChurnRounds += 1;
      if (churnRole === "action") this.churnSawAction = true;
      if (churnRole === "capture") this.churnSawCapture = true;
    } else if (hasKnowledgeSuccess) {
      this.singleStepChurnRounds = 0;
      this.churnSawAction = false;
      this.churnSawCapture = false;
    }

    // 2. Evaluate round progress / low-progress signals
    const hasToolError = calls.some(
      (c) => c.isError || EXPLICIT_OK_FALSE_RE.test(c.out) || VERIFIED_FAILED_RE.test(c.out),
    );
    const hasNoVisibleEffect = calls.some((c) => NO_VISIBLE_EFFECT_RE.test(c.out));
    const hasVisualChanged = calls.some((c) => VISUAL_CHANGED_RE.test(c.out));
    const hasVerifiedSatisfied = calls.some((c) => VERIFIED_SATISFIED_RE.test(c.out));

    const surfaceSig = extractSurfaceSignature(outputs);
    const surfaceChanged =
      surfaceSig !== null && this.lastSurfaceSignature !== null && surfaceSig !== this.lastSurfaceSignature;
    if (surfaceSig !== null) {
      this.lastSurfaceSignature = surfaceSig;
    }

    const readableHash = extractReadableContentHash(outputs);
    const readableChanged =
      readableHash !== null && this.lastReadableHash !== null && readableHash !== this.lastReadableHash;
    if (readableHash !== null) {
      this.lastReadableHash = readableHash;
    }

    const verifiedProgress =
      !hasToolError &&
      !hasNoVisibleEffect &&
      !obs.oscillating &&
      (hasVisualChanged || hasVerifiedSatisfied || surfaceChanged || readableChanged);

    const isLowProgressInteractive =
      hasInteractive && (hasToolError || hasNoVisibleEffect || !verifiedProgress);
    const isLowProgressRound = isLowProgressInteractive || hasToolError;

    // 3. Update counters and state transitions
    if (verifiedProgress) {
      this.consecutiveLowProgressRounds = 0;
      this.postPivotLowProgressRounds = 0;
      this.pivotStage = 0;
      // Still emit batching nudge if unbatched single-step act/screenshot churn hit threshold
      if (
        this.singleStepChurnRounds >= this.singleStepChurnNudgeRounds &&
        this.churnSawAction &&
        this.churnSawCapture
      ) {
        emittedBatchNudge = true;
        this.batchNudgeCount += 1;
        this.singleStepChurnRounds = 0;
        this.churnSawAction = false;
        this.churnSawCapture = false;
        nudges.push(this.buildBatchEfficiencyNudge());
        return {
          stage: this.pivotStage,
          shouldHardBreak: false,
          triggeredStage1Pivot: false,
          triggeredStage2Break: false,
          emittedBatchNudge,
          nudges,
          reason: "batch_efficiency_nudge",
        };
      }
      return {
        stage: this.pivotStage,
        shouldHardBreak: false,
        triggeredStage1Pivot: false,
        triggeredStage2Break: false,
        emittedBatchNudge: false,
        nudges,
        reason: "progress",
      };
    }

    if (hasKnowledgeSuccess && !hasInteractive && !hasToolError && !obs.oscillating) {
      // Stepping back to search docs/web/memories gives the post-research plan a fresh runway,
      // while keeping pivotStage=1 until actual task progress is verified (preventing infinite dodge).
      this.consecutiveLowProgressRounds = 0;
      this.postPivotLowProgressRounds = 0;
      return {
        stage: this.pivotStage,
        shouldHardBreak: false,
        triggeredStage1Pivot: false,
        triggeredStage2Break: false,
        emittedBatchNudge: false,
        nudges,
        reason: "knowledge_reframe",
      };
    }

    if (isLowProgressRound) {
      this.consecutiveLowProgressRounds += 1;
      if (this.pivotStage === 1) {
        this.postPivotLowProgressRounds += 1;
      }
    } else if (!obs.oscillating) {
      this.consecutiveLowProgressRounds = 0;
      this.postPivotLowProgressRounds = 0;
    }

    // 4. Two-stage escalation: Stage 1 (pivot, preserve budget) -> Stage 2 (hard break)
    if (this.pivotStage === 0) {
      const hitLowProgress = this.consecutiveLowProgressRounds >= this.lowProgressPivotRounds;
      if (obs.oscillating || hitLowProgress) {
        this.pivotStage = 1;
        this.stage1PivotCount += 1;
        this.postPivotLowProgressRounds = 0;
        nudges.push(this.buildStage1Nudge(obs, hasToolError && !hasInteractive));
        return {
          stage: 1,
          shouldHardBreak: false,
          triggeredStage1Pivot: true,
          triggeredStage2Break: false,
          emittedBatchNudge: false,
          nudges,
          reason: obs.oscillating ? "stage1_oscillation_pivot" : "stage1_low_progress_pivot",
        };
      }
    } else if (this.pivotStage === 1) {
      const hitPostPivotStall = this.postPivotLowProgressRounds >= this.postPivotBreakRounds;
      if (obs.oscillating || hitPostPivotStall) {
        this.pivotStage = 2;
        nudges.push(this.buildStage2Nudge(obs));
        return {
          stage: 2,
          shouldHardBreak: true,
          triggeredStage1Pivot: false,
          triggeredStage2Break: true,
          emittedBatchNudge: false,
          nudges,
          reason: obs.oscillating ? "stage2_post_pivot_oscillation" : "stage2_post_pivot_stall",
        };
      }
    } else if (this.pivotStage === 2) {
      return {
        stage: 2,
        shouldHardBreak: true,
        triggeredStage1Pivot: false,
        triggeredStage2Break: false,
        emittedBatchNudge: false,
        nudges,
        reason: obs.oscillating ? "stage2_post_pivot_oscillation" : "stage2_post_pivot_stall",
      };
    }

    // 5. Batching efficiency nudge (non-blocking) when single-step act/screenshot churn accumulates
    if (
      this.singleStepChurnRounds >= this.singleStepChurnNudgeRounds &&
      this.churnSawAction &&
      this.churnSawCapture
    ) {
      emittedBatchNudge = true;
      this.batchNudgeCount += 1;
      this.singleStepChurnRounds = 0;
      this.churnSawAction = false;
      this.churnSawCapture = false;
      nudges.push(this.buildBatchEfficiencyNudge());
      return {
        stage: this.pivotStage,
        shouldHardBreak: false,
        triggeredStage1Pivot: false,
        triggeredStage2Break: false,
        emittedBatchNudge,
        nudges,
        reason: "batch_efficiency_nudge",
      };
    }

    return {
      stage: this.pivotStage,
      shouldHardBreak: false,
      triggeredStage1Pivot: false,
      triggeredStage2Break: false,
      emittedBatchNudge: false,
      nudges,
      reason: "nominal",
    };
  }
}
