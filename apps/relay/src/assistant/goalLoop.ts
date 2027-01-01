/**
 * Persistent goal execution ledger, stop-hook completion gate, periodic oscillation
 * detector, and sliding-window multimodal context compactor for long-horizon assistant runs.
 */
import type { ContentBlock, Msg } from "./llmTypes.ts";

// ---------------------------------------------------------------------------
// Centralized Constants (no scattered magic numbers)
// ---------------------------------------------------------------------------

/** Expanded round budget for explicit persistent `/goal` executions. */
export const GOAL_MODE_MAX_ROUNDS = 48;
/** Maximum corrective stop-hook blocks before yielding so unresolvable loops terminate cleanly. */
export const GOAL_MAX_STOP_HOOK_INTERVENTIONS = 4;
/** Maximum stored checkpoints retained inside a single GoalLedger. */
const MAX_GOAL_CHECKPOINTS = 64;
/** Consecutive identical call streak that triggers the oscillation guard. */
export const OSCILLATION_IDENTICAL_STREAK_LIMIT = 3;
/** Minimum and maximum periodic cycle lengths checked for A-B-A / A-B-C-A-B-C loops. */
const OSCILLATION_MIN_PERIOD = 2;
const OSCILLATION_MAX_PERIOD = 4;
/** Default sliding-window cap of full-fidelity vision images retained in context. */
export const DEFAULT_MAX_RETAINED_IMAGES = 2;
/** Default max characters retained for compacted earlier tool snapshots. */
export const DEFAULT_MAX_OLD_SNAPSHOT_CHARS = 600;
/** Floor for `maxOldSnapshotChars` so the compaction marker fits within the char bound. */
const MIN_COMPACTED_SNAPSHOT_CHARS = 80;
/** Marker appended to compacted tool snapshots so repeated compaction passes stay strictly idempotent. */
const COMPACTED_SNAPSHOT_MARKER_RE = /\.\.\.\[compacted earlier snapshot(?:: \d+ chars)?\]$/;
/** Browser execution tools that require explicit verify/visual confirmation rather than generic progress. */
const BROWSER_GOAL_TOOLS = new Set(["browser_act", "browser_run"]);
/** Number of trailing user tool-result turns kept at full snapshot fidelity. */
const RECENT_UNCOMPACTED_TOOL_TURNS = 2;
/** Maximum concurrent detached background long-horizon goals allowed on one Relay. */
export const MAX_CONCURRENT_BACKGROUND_GOALS = 3;
/** Emit a non-spammy progress checkpoint to the thread every N rounds during background goals. */
export const GOAL_PROGRESS_HEARTBEAT_ROUNDS = 4;
/** Maximum completed/stopped background goal records retained in memory for `goal_status`. */
export const MAX_RECENT_BACKGROUND_GOALS = 12;
/** Leading slash-command matcher for persistent goal mode (`/goal <objective>`), rejecting file paths. */
const GOAL_COMMAND_RE = /^\/goal(?:\s+([\s\S]+))?$/i;
/** Explicit background execution phrasing (runs detached from the foreground chat queue). */
const BACKGROUND_GOAL_INTENT_RE =
  /(?:放(?:到|在)?后台|后台(?:帮我|去|持续|长程|跑|执行|肝|刷|运行|操作|挂机|推进|处理)|挂(?:在)?后台|转(?:到|入)?后台|run\s+in\s+(?:the\s+)?background|background\s+(?:goal|task|run))/i;
/** Explicit command to stop running background goals immediately. */
const BACKGROUND_GOAL_STOP_RE =
  /(?:停止|停下|中止|取消|终止)(?:全部|所有|当前)?后台(?:任务|目标|挂机|执行)|stop\s+(?:all\s+)?background\s+(?:goal|task)s?/i;
/** Natural-language long-horizon / continuous-execution phrasing (Chinese & English). */
const NATURAL_GOAL_INTENT_RE =
  /(?:长程(?:去)?(?:肝|刷|执行|操作|跑|完成|处理|做|推进|跟进)|持续(?:模式|执行|运行|操作|肝|刷|跟进|推进)|一直(?:做|跑|肝|刷|执行|操作|推进)到|帮我(?:长程)?(?:去)?肝|直到(?:完成|成功|打完|做完|搞定|结束|通关)|做完(?:再|才)停|不要中途停|keep\s+going\s+until|long[- ]horizon)/i;
const NATURAL_GOAL_NEGATION_RE =
  /(?:^|[，,。！!？?\s])(?:不要|别|停止|暂停|取消)(?:长程|持续|继续|执行|肝|刷)|(?:停下|先停|算了|stop\s+now|cancel\s+goal)/i;
const FUTURE_PROMISE_BLUFF_RE =
  /(?:我就(?:从|去|开始|接着|继续)|接下来我(?:去|来|会|继续)|我马上(?:点|去|开始|继续)|我(?:继续|接着)(?:肝|做|执行|操作))/;
const GOAL_CRITERIA_SPLIT_RE = /(?:^|\n)\s*(?:[-*•]|\d+[.)])\s+([^\n]+)/g;
const GOAL_INLINE_CRITERIA_RE = /(?:验收(?:标准|条件)?|criteria|checks?)\s*[:：]\s*([\s\S]+)$/i;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type GoalPhase = "active" | "resting" | "completed" | "blocked";
export type VisualEffectState = "changed" | "no_visible_effect" | "unknown";

export interface GoalModeRequest {
  active: boolean;
  objective: string;
  criteria: string[];
}

export interface GoalCriterion {
  id: string;
  description: string;
  done: boolean;
  evidence?: string;
}

export interface GoalCheckpoint {
  round: number;
  tool: string;
  summary: string;
  ok: boolean;
  visualEffect: VisualEffectState;
  handoffBlocked: boolean;
  verifiedSatisfied: boolean | null;
  ts: number;
}

export interface GoalCheckpointInput {
  round: number;
  tool: string;
  summary: string;
  ok: boolean;
  visualEffect?: VisualEffectState;
  handoffBlocked?: boolean;
  handoffReason?: string;
  /** Explicitly clears a sticky `handoffPending` pause (e.g., after owner-delegated resume succeeds). */
  handoffResolved?: boolean;
  verifiedSatisfied?: boolean | null;
  satisfyCriteriaIds?: readonly string[];
  /** When true and `satisfyCriteriaIds` is omitted, mark only the next unsatisfied criterion. */
  satisfyNextOnly?: boolean;
  ts?: number;
}

export interface GoalLedger {
  objective: string;
  phase: GoalPhase;
  criteria: GoalCriterion[];
  checkpoints: GoalCheckpoint[];
  stopHookBlocks: number;
  lastVisualEffect: VisualEffectState;
  lastVerifiedSatisfied: boolean | null;
  handoffPending: boolean;
  handoffReason?: string;
  oscillationDetected: boolean;
}

export interface GoalVerifyEvidence {
  verifiedSatisfied?: boolean;
  visualChanged?: boolean;
  handoffBlocked?: boolean;
  handoffReason?: string;
  oscillationDetected?: boolean;
  allCriteriaMet?: boolean;
}

export interface StopHookVerdict {
  allowStop: boolean;
  nextPhase: GoalPhase;
  reason:
    | "verified_complete"
    | "all_criteria_met"
    | "handoff_resting"
    | "oscillation_circuit_breaker"
    | "max_stop_hook_retries"
    | "verification_failed"
    | "no_visible_effect"
    | "no_evidence"
    | "criteria_unchecked";
  feedback?: string;
  uncheckedCriteria: string[];
}

export interface OscillationDetection {
  oscillating: boolean;
  kind: "none" | "identical_streak" | "periodic_loop";
  period: number;
  streak: number;
  pattern: string[];
}

export interface BackgroundGoalSnapshot {
  id: string;
  traceId: string;
  objective: string;
  phase: GoalPhase | "stopped" | "failed";
  round: number;
  maxRounds: number;
  lastStep: string;
  startedAt: number;
  updatedAt: number;
  endedAt?: number;
  summary?: string;
}

export interface BackgroundGoalParseResult {
  background: boolean;
  goal: GoalModeRequest;
}

export interface CompactionResult {
  messages: Msg[];
  compactedImages: number;
  compactedSnapshots: number;
  retainedImages: number;
}

// ---------------------------------------------------------------------------
// Goal Mode Parsing & Ledger Lifecycle
// ---------------------------------------------------------------------------

/**
 * Parses `/goal <objective>` requests (or an explicit persistent-mode flag) while rejecting
 * file-path-like tokens such as `/goal/plan.md`.
 */
export function parseGoalModeRequest(
  text: string | null | undefined,
  explicitPersistent = false,
): GoalModeRequest {
  const trimmed = typeof text === "string" ? text.trim() : "";
  if (!trimmed) {
    return { active: false, objective: "", criteria: [] };
  }

  let active = explicitPersistent;
  let body = trimmed;
  if (/^\/goal(?:\/|\.)/i.test(trimmed)) {
    return { active: false, objective: "", criteria: [] };
  }
  const m = GOAL_COMMAND_RE.exec(trimmed);
  if (m) {
    active = true;
    body = (m[1] ?? "").trim();
  } else if (!active && NATURAL_GOAL_INTENT_RE.test(trimmed) && !NATURAL_GOAL_NEGATION_RE.test(trimmed)) {
    active = true;
    body = trimmed;
  }
  if (!active || !body) {
    return { active: false, objective: "", criteria: [] };
  }

  const criteria: string[] = [];
  const inlineMatch = GOAL_INLINE_CRITERIA_RE.exec(body);
  const criteriaSource = inlineMatch?.[1]?.trim() ?? "";
  if (criteriaSource) {
    for (const part of criteriaSource.split(/[;；\n]+/)) {
      const cleaned = part.replace(/^\s*(?:[-*•]|\d+[.)])\s*/, "").trim();
      if (cleaned) criteria.push(cleaned);
    }
  } else {
    GOAL_CRITERIA_SPLIT_RE.lastIndex = 0;
    let itemMatch: RegExpExecArray | null;
    while ((itemMatch = GOAL_CRITERIA_SPLIT_RE.exec(body)) !== null) {
      const cleaned = itemMatch[1]?.trim() ?? "";
      if (cleaned) criteria.push(cleaned);
    }
  }

  const objective = inlineMatch ? body.slice(0, inlineMatch.index).trim() || body : body;
  return {
    active: true,
    objective,
    criteria: criteria.length > 0 ? criteria : [objective],
  };
}

/** Returns true when the user explicitly asks to stop currently running background goal jobs. */
export function isBackgroundGoalStopRequest(text: string | null | undefined): boolean {
  const trimmed = typeof text === "string" ? text.trim() : "";
  return Boolean(trimmed) && BACKGROUND_GOAL_STOP_RE.test(trimmed);
}

/**
 * Detects whether the user wants a long-horizon task to run detached in the background
 * (without blocking normal foreground chat turns), while rejecting negated/stop messages.
 */
export function parseBackgroundGoalRequest(text: string | null | undefined): BackgroundGoalParseResult {
  const trimmed = typeof text === "string" ? text.trim() : "";
  if (!trimmed || NATURAL_GOAL_NEGATION_RE.test(trimmed) || BACKGROUND_GOAL_STOP_RE.test(trimmed)) {
    return { background: false, goal: { active: false, objective: "", criteria: [] } };
  }
  const explicitBg = BACKGROUND_GOAL_INTENT_RE.test(trimmed);
  if (!explicitBg) {
    return { background: false, goal: parseGoalModeRequest(trimmed) };
  }
  const goal = parseGoalModeRequest(trimmed, true);
  return { background: goal.active, goal };
}

/** Creates a deterministic persistent GoalLedger for tracking long-horizon completion criteria. */
export function createGoalLedger(objective: string, criteria?: readonly string[]): GoalLedger {
  const cleanObjective = objective.trim() || "完成当前目标";
  const rawCriteria = (criteria ?? []).map((c) => c.trim()).filter(Boolean);
  const finalCriteria = rawCriteria.length > 0 ? rawCriteria : [cleanObjective];
  return {
    objective: cleanObjective,
    phase: "active",
    criteria: finalCriteria.map((description, idx) => ({
      id: `c${idx + 1}`,
      description,
      done: false,
    })),
    checkpoints: [],
    stopHookBlocks: 0,
    lastVisualEffect: "unknown",
    lastVerifiedSatisfied: null,
    handoffPending: false,
    oscillationDetected: false,
  };
}

/** Appends a tool execution checkpoint to the GoalLedger and updates verification/handoff state. */
export function recordGoalCheckpoint(ledger: GoalLedger, step: GoalCheckpointInput): GoalLedger {
  const visualEffect: VisualEffectState = step.visualEffect ?? "unknown";
  const handoffBlocked = Boolean(step.handoffBlocked);
  const verifiedSatisfied = step.verifiedSatisfied ?? null;

  ledger.checkpoints.push({
    round: step.round,
    tool: step.tool,
    summary: step.summary,
    ok: step.ok,
    visualEffect,
    handoffBlocked,
    verifiedSatisfied,
    ts: step.ts ?? Date.now(),
  });
  if (ledger.checkpoints.length > MAX_GOAL_CHECKPOINTS) {
    ledger.checkpoints.splice(0, ledger.checkpoints.length - MAX_GOAL_CHECKPOINTS);
  }

  if (visualEffect !== "unknown") {
    ledger.lastVisualEffect = visualEffect;
  } else if (verifiedSatisfied === true && ledger.lastVisualEffect === "no_visible_effect") {
    ledger.lastVisualEffect = "unknown";
  }
  if (verifiedSatisfied !== null) {
    ledger.lastVerifiedSatisfied = verifiedSatisfied;
    if (verifiedSatisfied) {
      const explicitIds = step.satisfyCriteriaIds?.length ? new Set(step.satisfyCriteriaIds) : null;
      if (explicitIds) {
        for (const c of ledger.criteria) {
          if (explicitIds.has(c.id)) {
            c.done = true;
            c.evidence = step.summary;
          }
        }
      } else if (step.satisfyNextOnly) {
        const nextUnchecked = ledger.criteria.find((c) => !c.done);
        if (nextUnchecked) {
          nextUnchecked.done = true;
          nextUnchecked.evidence = step.summary;
        }
      } else {
        for (const c of ledger.criteria) {
          if (!c.done) {
            c.done = true;
            c.evidence = step.summary;
          }
        }
      }
    }
  }

  if (handoffBlocked) {
    ledger.handoffPending = true;
    ledger.handoffReason = step.handoffReason || step.summary;
    ledger.phase = "resting";
  } else if (
    (ledger.handoffPending || ledger.phase === "resting") &&
    step.ok &&
    (step.handoffResolved === true ||
      (step.tool === "browser_act" &&
        (visualEffect === "changed" || verifiedSatisfied === true)))
  ) {
    ledger.handoffPending = false;
    ledger.handoffReason = undefined;
    if (ledger.phase === "resting") {
      ledger.phase = "active";
    }
  }
  return ledger;
}

/**
 * Evaluates whether a persistent goal loop may conclude cleanly on `proposedFinalText`:
 * - Hard-breaks on oscillation (`blocked`).
 * - Transitions cleanly to zero-token `resting` when awaiting real human auth/handoff.
 * - Blocks premature completion when criteria are unchecked, verification failed, or the last
 *   post-action visual/DOM diff reported `no_visible_effect`, returning structured feedback.
 */
export function evaluateStopHookGate(
  ledger: GoalLedger,
  proposedFinalText: string,
  verifyEvidence?: GoalVerifyEvidence,
): StopHookVerdict {
  const uncheckedCriteria = ledger.criteria.filter((c) => !c.done).map((c) => c.description);

  if (ledger.oscillationDetected || verifyEvidence?.oscillationDetected) {
    ledger.oscillationDetected = true;
    ledger.phase = "blocked";
    return {
      allowStop: true,
      nextPhase: "blocked",
      reason: "oscillation_circuit_breaker",
      uncheckedCriteria,
    };
  }

  if (ledger.handoffPending || verifyEvidence?.handoffBlocked) {
    ledger.handoffPending = true;
    if (verifyEvidence?.handoffReason) ledger.handoffReason = verifyEvidence.handoffReason;
    ledger.phase = "resting";
    return {
      allowStop: true,
      nextPhase: "resting",
      reason: "handoff_resting",
      uncheckedCriteria,
    };
  }

  const isFuturePromiseBluff = FUTURE_PROMISE_BLUFF_RE.test(proposedFinalText);
  const hasUnchecked = uncheckedCriteria.length > 0;

  if (
    verifyEvidence?.allCriteriaMet === true ||
    (verifyEvidence?.verifiedSatisfied === true && !isFuturePromiseBluff && (ledger.criteria.length <= 1 || !hasUnchecked))
  ) {
    for (const c of ledger.criteria) {
      if (!c.done) {
        c.done = true;
        c.evidence = c.evidence || "verified";
      }
    }
    ledger.lastVerifiedSatisfied = true;
    ledger.phase = "completed";
    return {
      allowStop: true,
      nextPhase: "completed",
      reason: "verified_complete",
      uncheckedCriteria: [],
    };
  }

  const lastVerifyFailed = verifyEvidence?.verifiedSatisfied === false || ledger.lastVerifiedSatisfied === false;
  const lastNoEffect = verifyEvidence?.visualChanged === false || ledger.lastVisualEffect === "no_visible_effect";
  const noEvidenceYet = ledger.checkpoints.length === 0;

  if (!lastVerifyFailed && !lastNoEffect && !noEvidenceYet && !isFuturePromiseBluff && !hasUnchecked) {
    ledger.phase = "completed";
    return {
      allowStop: true,
      nextPhase: "completed",
      reason: "all_criteria_met",
      uncheckedCriteria: [],
    };
  }

  // Non-browser tool goals (e.g., list_devices / read_agent / inspect_workspace / web_search)
  // never emit DOM `verified=satisfied`; allow clean completion once enough successful non-browser
  // checkpoints cover the criteria count and the final response is not a future-tense bluff.
  const usedBrowserTools = ledger.checkpoints.some((cp) => BROWSER_GOAL_TOOLS.has(cp.tool));
  const okCheckpoints = ledger.checkpoints.filter((cp) => cp.ok);
  if (
    !lastVerifyFailed &&
    !lastNoEffect &&
    !noEvidenceYet &&
    !isFuturePromiseBluff &&
    hasUnchecked &&
    !usedBrowserTools &&
    okCheckpoints.length >= ledger.criteria.length &&
    proposedFinalText.trim().length > 0
  ) {
    const lastOkSummary = okCheckpoints[okCheckpoints.length - 1]!.summary;
    for (const c of ledger.criteria) {
      if (!c.done) {
        c.done = true;
        c.evidence = c.evidence || lastOkSummary;
      }
    }
    ledger.phase = "completed";
    return {
      allowStop: true,
      nextPhase: "completed",
      reason: "all_criteria_met",
      uncheckedCriteria: [],
    };
  }

  if (ledger.stopHookBlocks >= GOAL_MAX_STOP_HOOK_INTERVENTIONS) {
    ledger.phase = "blocked";
    return {
      allowStop: true,
      nextPhase: "blocked",
      reason: "max_stop_hook_retries",
      uncheckedCriteria,
    };
  }

  ledger.stopHookBlocks += 1;
  ledger.phase = "active";

  const issues: string[] = [];
  let reason: StopHookVerdict["reason"] = "criteria_unchecked";
  if (lastVerifyFailed) {
    reason = "verification_failed";
    issues.push("最近一次目标验证未通过（verify 失败），不能提前结束，请先修复问题并重新 verify。");
  } else if (lastNoEffect) {
    reason = "no_visible_effect";
    issues.push("最近一次页面/视觉检查显示 no_visible_effect（画面无有效变化），请勿直接宣称完成；换用新定位、visual_tags 或滚动后再核验。");
  } else if (noEvidenceYet) {
    reason = "no_evidence";
    issues.push("当前尚未调用任何工具执行或核验目标，不能直接口头结束。");
  }
  if (hasUnchecked) {
    issues.push(`仍有未核验通过的验收项：${uncheckedCriteria.map((c, i) => `${i + 1}) ${c}`).join("；")}。`);
  }
  if (FUTURE_PROMISE_BLUFF_RE.test(proposedFinalText)) {
    issues.push("禁止口头承诺“我就接着做/马上点”后直接结束回合！请立刻继续调用工具推进下一步，直到验收通过或遇真实登录/人工门禁调用 handoff。");
  }

  const draftHint = proposedFinalText.trim()
    ? `你刚尝试回复“${proposedFinalText.trim().slice(0, 60)}”，但目标尚未通过闭环核验。`
    : "目标尚未通过闭环核验。";
  const feedback =
    `（目标守护拦截第 ${ledger.stopHookBlocks}/${GOAL_MAX_STOP_HOOK_INTERVENTIONS} 次：${draftHint}` +
    `${issues.join("")}` +
    "请继续调用工具完成剩余步骤并用 verify 或 visual_diff 核验；若确实卡在真实登录/验证码/人工授权，请调用 handoff 进入零消耗休眠等待人工接管。）";

  return {
    allowStop: false,
    nextPhase: "active",
    reason,
    feedback,
    uncheckedCriteria,
  };
}

// ---------------------------------------------------------------------------
// Oscillation Guard (Identical Streaks + A-B-A / A-B-C-A-B-C Periodic Loops)
// ---------------------------------------------------------------------------

/**
 * Detects zero-progress tool call oscillation:
 * 1. Consecutive identical calls (`A, A, A`).
 * 2. Periodic multi-step loops (`A, B, A, B` or `A, B, C, A, B, C` up to period 4).
 * 3. Immediate bounce (`A, B, A` with `A !== B`).
 */
export function detectToolOscillation(
  recentSignatures: readonly string[],
  opts?: { requireFullCycle?: boolean },
): OscillationDetection {
  const n = recentSignatures.length;
  if (n < OSCILLATION_IDENTICAL_STREAK_LIMIT) {
    return { oscillating: false, kind: "none", period: 0, streak: n, pattern: [] };
  }

  // 1. Consecutive identical streak (A, A, A)
  const last = recentSignatures[n - 1]!;
  let identicalStreak = 1;
  for (let i = n - 2; i >= 0; i -= 1) {
    if (recentSignatures[i] === last) identicalStreak += 1;
    else break;
  }
  if (identicalStreak >= OSCILLATION_IDENTICAL_STREAK_LIMIT) {
    return {
      oscillating: true,
      kind: "identical_streak",
      period: 1,
      streak: identicalStreak,
      pattern: [last],
    };
  }

  // 2. Full repeated periodic loops of length 2..4 (e.g. A-B-A-B, A-B-C-A-B-C)
  for (let period = OSCILLATION_MIN_PERIOD; period <= OSCILLATION_MAX_PERIOD; period += 1) {
    if (n < period * 2) continue;
    let matches = true;
    for (let offset = 0; offset < period; offset += 1) {
      if (recentSignatures[n - 1 - offset] !== recentSignatures[n - 1 - period - offset]) {
        matches = false;
        break;
      }
    }
    if (matches) {
      const pattern = recentSignatures.slice(n - period);
      const uniqueCount = new Set(pattern).size;
      if (uniqueCount >= 2) {
        return {
          oscillating: true,
          kind: "periodic_loop",
          period,
          streak: period * 2,
          pattern,
        };
      }
    }
  }

  // 3. Immediate A-B-A bounce (skipped when `requireFullCycle` demands 2 full alternating cycles A-B-A-B)
  if (!opts?.requireFullCycle) {
    const prev2 = recentSignatures[n - 3]!;
    const prev1 = recentSignatures[n - 2]!;
    if (last === prev2 && last !== prev1) {
      return {
        oscillating: true,
        kind: "periodic_loop",
        period: 2,
        streak: 3,
        pattern: [prev2, prev1],
      };
    }
  }

  return { oscillating: false, kind: "none", period: 0, streak: identicalStreak, pattern: [] };
}

// ---------------------------------------------------------------------------
// Sliding-Window Long-Horizon Context Compactor
// ---------------------------------------------------------------------------

function summarizeOldToolSnapshot(content: string, maxChars: number): string {
  const lines = content
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  const headerPicks: string[] = [];
  for (const line of lines) {
    if (/^(?:spaceId=|url=|title=|Title:|URL:|ownership=|ok=|code=|visualDiff=|batchResults=|Notice:)/i.test(line)) {
      headerPicks.push(line);
    }
    if (headerPicks.length >= 4) break;
  }
  const base = headerPicks.length > 0 ? headerPicks.join(" | ") : lines.slice(0, 3).join(" | ");
  const suffix = ` ...[compacted earlier snapshot: ${content.length} chars]`;
  if (suffix.length >= maxChars) {
    const shortMarker = "...[compacted earlier snapshot]";
    return shortMarker.length <= maxChars ? shortMarker : shortMarker.slice(0, maxChars);
  }
  const room = maxChars - suffix.length;
  const clipped = base.length > room ? base.slice(0, room) : base;
  return `${clipped}${suffix}`;
}

/**
 * Sliding-window context compactor for long-horizon multi-turn runs (36+ turns):
 * - Keeps the latest `maxRetainedImages` (default 2) vision image blocks in full fidelity.
 * - Replaces older base64 image blocks with a compact 1-line placeholder.
 * - Compacts older verbose `tool_result` snapshots exceeding `maxOldSnapshotChars` (default 600)
 *   into compact header summaries while keeping recent tool turns untouched.
 */
export function compactLongHorizonMessages(
  messages: readonly Msg[],
  maxRetainedImages = DEFAULT_MAX_RETAINED_IMAGES,
  maxOldSnapshotChars = DEFAULT_MAX_OLD_SNAPSHOT_CHARS,
): CompactionResult {
  const imageCoords: Array<{ msgIdx: number; blockIdx: number }> = [];
  const toolResultMsgIndices: number[] = [];

  for (let mi = 0; mi < messages.length; mi += 1) {
    const msg = messages[mi]!;
    if (!Array.isArray(msg.content)) continue;
    let hasToolResult = false;
    for (let bi = 0; bi < msg.content.length; bi += 1) {
      const blk = msg.content[bi]!;
      if (blk.type === "image") {
        imageCoords.push({ msgIdx: mi, blockIdx: bi });
      } else if (blk.type === "tool_result") {
        hasToolResult = true;
      }
    }
    if (hasToolResult) {
      toolResultMsgIndices.push(mi);
    }
  }

  const retainImgCap =
    typeof maxRetainedImages === "number" && Number.isFinite(maxRetainedImages)
      ? Math.max(0, Math.floor(maxRetainedImages))
      : DEFAULT_MAX_RETAINED_IMAGES;
  const safeMaxSnapshotChars =
    typeof maxOldSnapshotChars === "number" && Number.isFinite(maxOldSnapshotChars)
      ? Math.max(MIN_COMPACTED_SNAPSHOT_CHARS, Math.floor(maxOldSnapshotChars))
      : DEFAULT_MAX_OLD_SNAPSHOT_CHARS;
  const keepImageSet = new Set<string>();
  const startKeepImg = Math.max(0, imageCoords.length - retainImgCap);
  for (let i = startKeepImg; i < imageCoords.length; i += 1) {
    const c = imageCoords[i]!;
    keepImageSet.add(`${c.msgIdx}:${c.blockIdx}`);
  }

  const recentToolTurnCutoff =
    toolResultMsgIndices.length > RECENT_UNCOMPACTED_TOOL_TURNS
      ? toolResultMsgIndices[toolResultMsgIndices.length - RECENT_UNCOMPACTED_TOOL_TURNS]!
      : -1;

  let compactedImages = 0;
  let compactedSnapshots = 0;
  let retainedImages = 0;

  const nextMessages: Msg[] = messages.map((msg, mi) => {
    if (!Array.isArray(msg.content)) return msg;
    let changed = false;
    const nextBlocks: ContentBlock[] = msg.content.map((blk, bi) => {
      if (blk.type === "image") {
        if (keepImageSet.has(`${mi}:${bi}`)) {
          retainedImages += 1;
          return blk;
        }
        changed = true;
        compactedImages += 1;
        return {
          type: "text",
          text: `[compacted earlier ${blk.mimeType || "image"} screenshot: retained latest ${retainImgCap} image(s)]`,
        };
      }
      if (
        blk.type === "tool_result" &&
        mi < recentToolTurnCutoff &&
        !COMPACTED_SNAPSHOT_MARKER_RE.test(blk.content) &&
        blk.content.length > safeMaxSnapshotChars
      ) {
        changed = true;
        compactedSnapshots += 1;
        return {
          ...blk,
          content: summarizeOldToolSnapshot(blk.content, safeMaxSnapshotChars),
        };
      }
      return blk;
    });
    return changed ? { ...msg, content: nextBlocks } : msg;
  });

  return {
    messages: nextMessages,
    compactedImages,
    compactedSnapshots,
    retainedImages,
  };
}
