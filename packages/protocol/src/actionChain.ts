/**
 * Standard 2-parameter Action-Chain Decision Plugin protocol, runtime validators,
 * desktop-first action presets, and centralized named bounds.
 *
 * Caller contract:
 *   1. `goal`: string or structured `{ objective, doneCriteria?, antiCriteria?, verifyExpect?, textSlots?, maxSteps?, maxWallMs?, safetyPolicy? }`
 *   2. `actions`: caller-authored declarative `ActionChainActionDef[]` (falls back to built-in desktop/browser presets when omitted)
 *
 * All limits and thresholds are centralized as exported named constants with explicit basis.
 */

// ---------------------------------------------------------------------------
// Centralized Named Constants (zero scattered magic numbers)
// ---------------------------------------------------------------------------

/** Hard cap on ranked UI candidates per decision pass (+ `none` = 24, avoiding the 26-option knockout cliff). */
export const ACTION_CHAIN_MAX_CANDIDATES = 23;

/** Minimum actionable AX elements before falling back to coarse-to-fine Set-of-Mark visual grid grounding. */
export const ACTION_CHAIN_MIN_CANDIDATES_FOR_AX_ONLY = 3;

/** Minimum elements required to treat a window/page transition as populated (avoids empty-window 400s). */
export const ACTION_CHAIN_MIN_CANDIDATES_READY = 2;

/** Maximum caller-authored actions allowed in a single chain schema. */
export const ACTION_CHAIN_MAX_ACTIONS = 24;

/** Maximum sub-steps permitted inside a single atomic `microBatch`. */
export const ACTION_CHAIN_MAX_MICRO_BATCH_STEPS = 8;

/** Maximum nested `microBatch` reference depth (self/mutual cycles are always rejected). */
export const ACTION_CHAIN_MAX_MICRO_BATCH_DEPTH = 2;

/** Step budget bounds. */
export const ACTION_CHAIN_MIN_STEPS = 1;
export const ACTION_CHAIN_DEFAULT_MAX_STEPS = 16;
export const ACTION_CHAIN_MAX_STEPS = 64;

/** Total wall-clock budget bounds (milliseconds). */
export const ACTION_CHAIN_MIN_WALL_MS = 1_000;
export const ACTION_CHAIN_DEFAULT_MAX_WALL_MS = 30_000;
export const ACTION_CHAIN_MAX_WALL_MS = 300_000;

/** Per-step decision API hard circuit-breaker timeout bounds (milliseconds). */
export const ACTION_CHAIN_MIN_API_TIMEOUT_MS = 300;
export const ACTION_CHAIN_API_TIMEOUT_MS = 2_500;
export const ACTION_CHAIN_MAX_API_TIMEOUT_MS = 30_000;

/** Event-driven 2-phase trimmedMAD frame-diff early exit bounds. */
export const ACTION_CHAIN_STABLE_FRAMES_REQUIRED = 2;
export const ACTION_CHAIN_FRAME_POLL_INTERVAL_MS = 16;
export const ACTION_CHAIN_ONSET_CAP_MS = 120;
export const ACTION_CHAIN_POST_ACTION_SETTLE_CAP_MS = 600;
export const ACTION_CHAIN_APP_LAUNCH_SETTLE_CAP_MS = 1_500;
export const ACTION_CHAIN_NAV_CAP_MS = 2_500;

/** 64x40 thumbnail geometry and trimmedMAD thresholds (drops top 1% outlier pixels to ignore 1Hz blinking carets). */
export const ACTION_CHAIN_THUMB_WIDTH = 64;
export const ACTION_CHAIN_THUMB_HEIGHT = 40;
export const ACTION_CHAIN_TRIMMED_MAD_DROP_RATIO = 0.01;
export const ACTION_CHAIN_FRAME_DIFF_ONSET_THRESHOLD = 0.015;
export const ACTION_CHAIN_FRAME_DIFF_STABLE_THRESHOLD = 0.003;

/** AX pruning hard budgets (Electron / large native trees stay <= 35ms). */
export const ACTION_CHAIN_AX_MAX_DEPTH = 12;
export const ACTION_CHAIN_AX_MAX_VISITED = 600;
export const ACTION_CHAIN_AX_WALL_BUDGET_MS = 35;
export const ACTION_CHAIN_AX_MIN_DIM_PT = 4;
export const ACTION_CHAIN_AX_DEDUP_GRID_PT = 8;
export const ACTION_CHAIN_AX_ROW_BUCKET_PT = 24;

/** Object-Centric Auto-SoM bounds (360x225 contour scan + IoU dedup + external badge placement). */
export const ACTION_CHAIN_SOM_SCAN_WIDTH = 360;
export const ACTION_CHAIN_SOM_SCAN_HEIGHT = 225;
export const ACTION_CHAIN_SOM_MIN_BOX_PX = 16;
export const ACTION_CHAIN_SOM_MAX_BOX_W_PX = 260;
export const ACTION_CHAIN_SOM_MAX_BOX_H_PX = 90;
export const ACTION_CHAIN_SOM_OCR_PADDING_PT = 4;
export const ACTION_CHAIN_SOM_IOU_DEDUP_THRESHOLD = 0.50;
export const ACTION_CHAIN_SOM_BADGE_CLEARANCE_PX = 18;
export const ACTION_CHAIN_SOM_CONF_FLOOR = 0.55;

/** Low-latency JPEG visual capture parameters (sweet spot for clarity vs visual tokens). */
export const ACTION_CHAIN_JPEG_QUALITY = 65;
export const ACTION_CHAIN_JPEG_MAX_WIDTH = 640;
export const ACTION_CHAIN_SOM_MAX_WIDTH = 512;

/** Calibrated termination & gate thresholds backed by empirical RL/desktop benchmarks. */
export const ACTION_CHAIN_DONE_NOUL_THRESHOLD = 0.90;
export const ACTION_CHAIN_DONE_CONF_THRESHOLD = 0.85;
export const ACTION_CHAIN_CONF_ESCALATE_FLOOR = 0.60;
export const ACTION_CHAIN_VISUAL_FALLBACK_CONF = 0.75;
export const ACTION_CHAIN_MARGIN_MIN_DELTA = 0.20;
export const ACTION_CHAIN_NONE_PROB_THRESHOLD = 0.20;
export const ACTION_CHAIN_RISK_GATE_THRESHOLD = 0.50;
export const ACTION_CHAIN_DEFAULT_AUTOTHINK_GATE = 0.75;
export const ACTION_CHAIN_MIN_GATE = 0.05;
export const ACTION_CHAIN_MAX_GATE = 0.99;

/** Desktop injection hygiene & takeover guardrails (CGEvent synthetic tag + Mouse Wins + Esc Esc). */
export const ACTION_CHAIN_EVENT_SOURCE_USER_DATA = 0x48525043; // ASCII "HRPC"
export const ACTION_CHAIN_MOUSE_WINS_DRIFT_PT = 12;
export const ACTION_CHAIN_DOUBLE_ESC_WINDOW_MS = 400;
export const ACTION_CHAIN_CLICK_HOVER_SETTLE_MS = 8;
export const ACTION_CHAIN_CLICK_HOLD_MS = 20;
export const ACTION_CHAIN_DRAG_INTERP_STEPS = 10;
export const ACTION_CHAIN_DRAG_STEP_DELAY_MS = 8;
export const ACTION_CHAIN_CLIPBOARD_PASTE_SETTLE_MS = 45;

/** Rung 3 fallback coarse-grid geometry: 6x4 (24 cells, +/-18% overlap) -> local Auto-SoM snap. */
export const ACTION_CHAIN_GRID_COLS = 6;
export const ACTION_CHAIN_GRID_ROWS = 4;
export const ACTION_CHAIN_GRID_OVERLAP_RATIO = 0.18;
export const ACTION_CHAIN_GRID_MAX_DEPTH = 2;

/** Loop watchdog limits. */
export const ACTION_CHAIN_STALL_LIMIT = 2;
export const ACTION_CHAIN_LOW_CONF_STREAK_LIMIT = 2;

/** String & slot validation caps. */
export const ACTION_CHAIN_MAX_ID_CHARS = 48;
export const ACTION_CHAIN_MAX_LABEL_CHARS = 80;
export const ACTION_CHAIN_MAX_DESC_CHARS = 240;
export const ACTION_CHAIN_MAX_OBJECTIVE_CHARS = 1_000;
export const ACTION_CHAIN_MAX_CRITERIA_CHARS = 600;
export const ACTION_CHAIN_MAX_TEXT_SLOTS = 24;
export const ACTION_CHAIN_MAX_SLOT_VALUE_CHARS = 2_000;
export const ACTION_CHAIN_MAX_EXTRA_RISK_KEYWORDS = 32;
export const ACTION_CHAIN_MAX_WAIT_MS = 5_000;
export const ACTION_CHAIN_MAX_HOLD_MS = 15_000;
export const ACTION_CHAIN_MAX_CHORD_KEYS = 4;
export const ACTION_CHAIN_MAX_DRAG_STEPS = 60;
export const ACTION_CHAIN_MAX_DRAG_DURATION_MS = 5_000;
export const ACTION_CHAIN_MAX_SCROLL_DELTA = 4_000;
export const ACTION_CHAIN_MAX_URL_CHARS = 512;
export const ACTION_CHAIN_MAX_MODEL_CHARS = 120;
export const ACTION_CHAIN_MAX_ENV_NAME_CHARS = 64;

/** Standardized handoff token surfaced when human intervention or safety approval is required. */
export const ACTION_CHAIN_HANDOFF_SIGNAL = "[HANDOFF_RECOMMENDED]" as const;

// ---------------------------------------------------------------------------
// Schema Types
// ---------------------------------------------------------------------------

export const ACTION_CHAIN_ACTION_KINDS = [
  // First-class native desktop actions
  "desktop_click",
  "desktop_double_click",
  "desktop_right_click",
  "desktop_type",
  "desktop_hotkey",
  "desktop_scroll",
  "desktop_drag",
  "desktop_focus_app",
  "desktop_zoom_region",
  "desktop_wait_stable",
  // Universal / cross-target & legacy-compatible verbs
  "click",
  "dblclick",
  "right_click",
  "mouse_move",
  "mouse_down",
  "mouse_up",
  "drag",
  "fill",
  "press",
  "key_down",
  "key_up",
  "key_hold",
  "scroll",
  "navigate",
  "wait",
  "batch",
  "opencu_click",
  "opencu_key",
  "opencu_type",
  "opencu_drag",
  "opencu_scroll",
  "custom",
] as const;

export type ActionChainActionKind = (typeof ACTION_CHAIN_ACTION_KINDS)[number];

export const ACTION_CHAIN_TARGET_MODES = [
  "ax_ref",
  "dom_ref",
  "som_tag",
  "grid_cell",
  "point",
  "slot",
  "none",
] as const;

export type ActionChainTargetMode = (typeof ACTION_CHAIN_TARGET_MODES)[number];

export const DECISION_BACKEND_PROVIDERS = [
  "systemone",
  "openai_json",
  "gemini_decisions",
  "mock",
] as const;

export type DecisionBackendProvider = (typeof DECISION_BACKEND_PROVIDERS)[number];

export const DECISION_THINK_MODES = ["never", "auto", "always"] as const;
export type DecisionThinkMode = (typeof DECISION_THINK_MODES)[number];

export interface ActionChainPoint {
  x: number;
  y: number;
}

export interface ActionChainScrollDelta {
  dx?: number;
  dy?: number;
}

export interface ActionChainDragDelta {
  dx: number;
  dy: number;
}

export interface ActionChainMicroStep {
  /** Execute an inline primitive kind OR reference another action by `actionId`. */
  actionId?: string;
  kind?: Exclude<ActionChainActionKind, "batch">;
  targetMode?: ActionChainTargetMode;
  refId?: string;
  slotKey?: string;
  text?: string;
  key?: string;
  keys?: string[];
  holdMs?: number;
  modifiers?: string[];
  button?: "left" | "right" | "middle";
  url?: string;
  appName?: string;
  scrollDelta?: ActionChainScrollDelta;
  dragDelta?: ActionChainDragDelta;
  dragSteps?: number;
  dragDurationMs?: number;
  point?: ActionChainPoint;
  waitMs?: number;
}

export interface ActionChainActionDef {
  id: string;
  kind: ActionChainActionKind;
  label: string;
  description?: string;
  targetMode?: ActionChainTargetMode;
  slotKey?: string;
  key?: string;
  keys?: string[];
  holdMs?: number;
  modifiers?: string[];
  button?: "left" | "right" | "middle";
  text?: string;
  url?: string;
  appName?: string;
  scrollDelta?: ActionChainScrollDelta;
  dragDelta?: ActionChainDragDelta;
  dragSteps?: number;
  dragDurationMs?: number;
  point?: ActionChainPoint;
  waitMs?: number;
  microBatch?: ActionChainMicroStep[];
  risky?: boolean;
  /** Caller opt-in allowing destructive controls ONLY when explicitly requested in schema. */
  allowDestructive?: boolean;
}

export interface ActionChainSafetyPolicy {
  blockDestructive?: boolean;
  allowDestructive?: boolean;
  blockPayment?: boolean;
  blockAuthOrPassword?: boolean;
  blockExternalSend?: boolean;
  requireWindowFocusMatch?: boolean;
  mouseWinsAbort?: boolean;
  restoreCursorOnDone?: boolean;
  extraRiskKeywords?: string[];
}

export interface ActionChainVerifyExpect {
  appNameContains?: string;
  windowTitleContains?: string;
  urlContains?: string;
  visibleTextContains?: string;
  absentTextContains?: string;
}

export interface ActionChainStructuredGoal {
  objective: string;
  doneCriteria?: string;
  antiCriteria?: string;
  verifyExpect?: ActionChainVerifyExpect;
  textSlots?: Record<string, string>;
  maxSteps?: number;
  maxWallMs?: number;
  safetyPolicy?: ActionChainSafetyPolicy;
}

export type ActionChainGoal = string | ActionChainStructuredGoal;

export interface DecisionBackendConfig {
  provider: DecisionBackendProvider;
  baseUrl?: string;
  model?: string;
  /** Environment variable name holding the API credential (never stores raw secret values). */
  apiKeyEnv?: string;
  /** Safe opaque credential source identifier discovered locally or on relay (e.g. `omp:custom`, `assistant:gemini`); never holds a raw key. */
  localAuthSource?: string;
  apiTimeoutMs?: number;
  thinkMode?: DecisionThinkMode;
  gate?: number;
  bypassProxy?: boolean;
  supportsImages?: boolean;
}

export interface ActionChainDiscoveredModel {
  id: string;
  label: string;
  source: "google" | "omp" | "pi" | "assistant" | "local" | "env";
  sourceLabel: string;
  provider: Exclude<DecisionBackendProvider, "mock">;
  model: string;
  baseUrl?: string;
  apiKeyEnv?: string;
  localAuthSource?: string;
  bypassProxy?: boolean;
  supportsImages?: boolean;
  ready: boolean;
  authHint: string;
}

export interface ActionChainDiscoverResult {
  hostId?: string;
  hostName?: string;
  models: ActionChainDiscoveredModel[];
  hasProxy: boolean;
}

export interface ActionChainProbeParams {
  backend: DecisionBackendConfig;
  /** Transient key injected only by trusted Relay -> Hostd RPC when probing a sealed key; never persisted or logged. */
  apiKey?: string;
  timeoutMs?: number;
}
export interface ActionChainProbeResult {
  ok: boolean;
  quickTimeout?: true;
  latencyMs: number;
  provider: DecisionBackendProvider;
  model?: string;
  endpointHost?: string;
  viaProxy?: boolean;
  authMode?: string;
  detail?: string;
  error?: string;
}

export interface ActionChainTargetConfig {
  /** Primary execution mode: `"desktop"` (default) or optional `"browser"`. */
  mode?: "desktop" | "browser";
  appName?: string;
  windowId?: string;
  displayId?: string;
  /** Optional OpenCU target identifier (e.g. `"host"` or `"android:<serial>"`). */
  target?: string;
  spaceId?: string;
  page?: string;
  /** Optional browser URL to open when `mode === "browser"` and no `spaceId` is open. */
  url?: string;
}

export interface ActionChainBudgets {
  maxSteps?: number;
  maxWallMs?: number;
  apiTimeoutMs?: number;
  confEscalateFloor?: number;
}

export interface ActionChainTacticalPlannerConfig {
  /** Enables the upper-tier short-horizon tactical planner ahead of the lower-tier action-chain executor. */
  enabled?: boolean;
  /** Optional OpenAI-compatible multimodal chat completions base URL (validated http/https, zero embedded credentials). */
  baseUrl?: string;
  model?: string;
  /** Environment variable name holding the planner API key (never stores a raw secret). */
  apiKeyEnv?: string;
  timeoutMs?: number;
  bypassProxy?: boolean;
  /** Whether to fall back to the deterministic strategy planner when LLM output is invalid/unavailable (default true). */
  fallbackOnError?: boolean;
}

export interface ActionChainRunParams {
  goal: ActionChainGoal;
  actions?: ActionChainActionDef[];
  target?: ActionChainTargetConfig;
  backend?: DecisionBackendConfig;
  tacticalPlanner?: ActionChainTacticalPlannerConfig;
  budgets?: ActionChainBudgets;
  runId?: string;
}

export type ActionChainStatus =
  | "done"
  | "escalate"
  | "handoff_required"
  | "budget_exhausted"
  | "cancelled"
  | "error";

export type ActionChainGroundingMode = "ax" | "auto_som" | "tier2_pixel" | "coarse_grid_snap" | "dom";

export type ActionChainTakeoverState = "PAUSED_BY_HUMAN" | "ABORTED_BY_HUMAN";

export interface ActionChainStepTrace {
  step: number;
  stateHash: string;
  mode: ActionChainGroundingMode;
  candidateCount: number;
  maskedCount: number;
  doneNoul: number;
  doneConfidence: number;
  riskGate: number;
  chosenActionId: string;
  chosenTargetRef: string;
  chosenSlotKey?: string;
  actionConfidence: number;
  actionMargin: number;
  targetConfidence: number;
  targetMargin: number;
  noneProbability: number;
  usedVisualFrame: boolean;
  zoomDepth: number;
  observeMs: number;
  decisionMs: number;
  executeMs: number;
  settleMs: number;
  totalStepMs: number;
  stateChanged: boolean;
  frameDiffEarlyExit?: boolean;
  escalatedReason?: string;
  handoffReason?: string;
  note?: string;
}

export interface ActionChainMetrics {
  totalSteps: number;
  executedActions: number;
  microBatchSubStepsExecuted: number;
  earlyExitSettles: number;
  visualFallbacks: number;
  gridZooms: number;
  maskedPairs: number;
  oscillationsDetected: number;
  safetyBlocks: number;
  observeP50Ms: number;
  observeP95Ms: number;
  decisionP50Ms: number;
  decisionP95Ms: number;
  settleP50Ms: number;
  settleP95Ms: number;
  stepP50Ms: number;
  stepP95Ms: number;
}

export interface ActionChainRunResult {
  runId: string;
  status: ActionChainStatus;
  summary: string;
  reason?: string;
  stepsExecuted: number;
  elapsedMs: number;
  finalApp?: string;
  finalWindowTitle?: string;
  finalUrl?: string;
  verified?: boolean;
  handoffSignal?: typeof ACTION_CHAIN_HANDOFF_SIGNAL;
  takeoverState?: ActionChainTakeoverState;
  metrics: ActionChainMetrics;
  trace: ActionChainStepTrace[];
}

export interface NormalizedActionChainRun {
  runId: string;
  goal: Required<Pick<ActionChainStructuredGoal, "objective" | "doneCriteria" | "antiCriteria" | "textSlots" | "maxSteps" | "maxWallMs">> & {
    verifyExpect?: ActionChainVerifyExpect;
    safetyPolicy: Required<Omit<ActionChainSafetyPolicy, "extraRiskKeywords">> & { extraRiskKeywords: string[] };
  };
  actions: ActionChainActionDef[];
  target: Required<Pick<ActionChainTargetConfig, "mode">> & Omit<ActionChainTargetConfig, "mode">;
  backend: DecisionBackendConfig;
  tacticalPlanner?: ActionChainTacticalPlannerConfig;
  budgets: Required<ActionChainBudgets>;
}

// ---------------------------------------------------------------------------
// Built-In Presets (Desktop Computer Use First-Class + Optional Browser)
// ---------------------------------------------------------------------------

export const DEFAULT_DESKTOP_ACTION_CHAIN_PRESETS: readonly ActionChainActionDef[] = [
  {
    id: "desktop_click",
    kind: "desktop_click",
    label: "Click UI element or grid cell",
    description: "Left-click the chosen frontmost-window AX ref (@dN), Set-of-Mark tag (@sN), or grid cell (@gN).",
    targetMode: "ax_ref",
  },
  {
    id: "desktop_double_click",
    kind: "desktop_double_click",
    label: "Double-click UI element",
    description: "Double-click a list row, file item, or control requiring activation.",
    targetMode: "ax_ref",
  },
  {
    id: "desktop_right_click",
    kind: "desktop_right_click",
    label: "Right-click UI element",
    description: "Open context menu on the chosen control or region.",
    targetMode: "ax_ref",
  },
  {
    id: "desktop_type",
    kind: "desktop_type",
    label: "Click field and enter text slot",
    description: "Focus the target input and enter text (uses clipboard paste automatically for CJK/Unicode).",
    targetMode: "ax_ref",
  },
  {
    id: "desktop_hotkey",
    kind: "desktop_hotkey",
    label: "Press keyboard shortcut or Enter",
    description: "Send a keyboard key or modifier combo (default Return) to the verified focused window.",
    targetMode: "none",
    key: "Return",
  },
  {
    id: "desktop_scroll_down",
    kind: "desktop_scroll",
    label: "Scroll active window down",
    description: "Scroll down in the frontmost window to reveal off-screen controls or content.",
    targetMode: "none",
    scrollDelta: { dx: 0, dy: 420 },
  },
  {
    id: "desktop_scroll_up",
    kind: "desktop_scroll",
    label: "Scroll active window up",
    description: "Scroll up in the frontmost window.",
    targetMode: "none",
    scrollDelta: { dx: 0, dy: -420 },
  },
  {
    id: "desktop_zoom_region",
    kind: "desktop_zoom_region",
    label: "Zoom into 6x4 region and snap Auto-SoM",
    description: "Select a coarse 6x4 region cell (@g1..@g24) to crop at 640px and run local Auto-SoM contour/OCR snapping.",
    targetMode: "grid_cell",
  },
  {
    id: "desktop_wait_stable",
    kind: "desktop_wait_stable",
    label: "Wait for UI to settle",
    description: "Wait briefly until frame-diff converges when an animation or transition is still running.",
    targetMode: "none",
    waitMs: 300,
  },
] as const;

export const DEFAULT_BROWSER_ACTION_CHAIN_PRESETS: readonly ActionChainActionDef[] = [
  {
    id: "click",
    kind: "click",
    label: "Click page element",
    description: "Click the chosen @eN element.",
    targetMode: "dom_ref",
  },
  {
    id: "fill",
    kind: "fill",
    label: "Fill input with text slot",
    description: "Fill the chosen input element with a value from textSlots.",
    targetMode: "dom_ref",
  },
  {
    id: "press",
    kind: "press",
    label: "Press Enter",
    description: "Submit focused control with Enter.",
    targetMode: "none",
    key: "Enter",
  },
  {
    id: "scroll_down",
    kind: "scroll",
    label: "Scroll page down",
    description: "Scroll down to reveal more content.",
    targetMode: "none",
    scrollDelta: { dx: 0, dy: 480 },
  },
  {
    id: "wait",
    kind: "wait",
    label: "Wait for transition",
    description: "Wait for frame-diff convergence.",
    targetMode: "none",
    waitMs: 300,
  },
] as const;

// ---------------------------------------------------------------------------
// Validation & Sanitization
// ---------------------------------------------------------------------------

export class ActionChainValidationError extends Error {
  readonly code = "bad_request" as const;
  readonly field: string;

  constructor(field: string, message: string) {
    super(`${field}: ${message}`);
    this.name = "ActionChainValidationError";
    this.field = field;
  }
}

const VALID_ACTION_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,47}$/;
const VALID_ENV_NAME_RE = /^[A-Z][A-Z0-9_]{1,63}$/;
const ACTION_KIND_SET = new Set<string>(ACTION_CHAIN_ACTION_KINDS);
const TARGET_MODE_SET = new Set<string>(ACTION_CHAIN_TARGET_MODES);
const PROVIDER_SET = new Set<string>(DECISION_BACKEND_PROVIDERS);
const THINK_MODE_SET = new Set<string>(DECISION_THINK_MODES);

function clampInt(raw: unknown, fallback: number, min: number, max: number, field: string): number {
  if (raw === undefined || raw === null) return fallback;
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    throw new ActionChainValidationError(field, "must be a finite number");
  }
  const rounded = Math.round(raw);
  if (rounded < min || rounded > max) {
    throw new ActionChainValidationError(field, `must be between ${min} and ${max}`);
  }
  return rounded;
}

function clampFloat(raw: unknown, fallback: number, min: number, max: number, field: string): number {
  if (raw === undefined || raw === null) return fallback;
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    throw new ActionChainValidationError(field, "must be a finite number");
  }
  if (raw < min || raw > max) {
    throw new ActionChainValidationError(field, `must be between ${min} and ${max}`);
  }
  return raw;
}

function cleanNonEmptyString(raw: unknown, maxLen: number, field: string): string {
  if (typeof raw !== "string") {
    throw new ActionChainValidationError(field, "must be a non-empty string");
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new ActionChainValidationError(field, "must not be empty");
  }
  if (trimmed.length > maxLen) {
    throw new ActionChainValidationError(field, `exceeds maximum length of ${maxLen}`);
  }
  return trimmed;
}

function cleanOptionalString(raw: unknown, maxLen: number, field: string): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "string") {
    throw new ActionChainValidationError(field, "must be a string");
  }
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.length > maxLen) {
    throw new ActionChainValidationError(field, `exceeds maximum length of ${maxLen}`);
  }
  return trimmed;
}

function validateSafeHttpUrl(raw: string, field: string): string {
  if (raw.length > ACTION_CHAIN_MAX_URL_CHARS) {
    throw new ActionChainValidationError(field, `exceeds maximum URL length (${ACTION_CHAIN_MAX_URL_CHARS})`);
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new ActionChainValidationError(field, "must be a valid http(s) URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ActionChainValidationError(field, "only http:// and https:// URLs are permitted");
  }
  if (parsed.username || parsed.password) {
    throw new ActionChainValidationError(field, "URL must not embed credentials");
  }
  return parsed.toString().replace(/\/+$/, "");
}

/**
 * Sanitizes a DecisionBackendConfig for persisted settings or runtime requests.
 * Rejects malformed providers, embedded URL credentials, or raw secret keys.
 */
export function sanitizeDecisionBackendConfig(
  raw: unknown,
  opts?: { strict?: boolean },
): DecisionBackendConfig | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    if (opts?.strict) throw new ActionChainValidationError("backend", "must be an object or null");
    return null;
  }
  const obj = raw as Record<string, unknown>;
  const providerRaw = typeof obj.provider === "string" ? obj.provider.trim() : "";
  if (!PROVIDER_SET.has(providerRaw)) {
    if (opts?.strict) {
      throw new ActionChainValidationError(
        "backend.provider",
        `must be one of ${DECISION_BACKEND_PROVIDERS.join(", ")}`,
      );
    }
    return null;
  }
  const provider = providerRaw as DecisionBackendProvider;

  let baseUrl: string | undefined;
  if (obj.baseUrl !== undefined && obj.baseUrl !== null && String(obj.baseUrl).trim() !== "") {
    if (typeof obj.baseUrl !== "string") {
      if (opts?.strict) throw new ActionChainValidationError("backend.baseUrl", "must be a string");
      return null;
    }
    try {
      baseUrl = validateSafeHttpUrl(obj.baseUrl.trim(), "backend.baseUrl");
    } catch (err) {
      if (opts?.strict) throw err;
      return null;
    }
  }

  let model: string | undefined;
  if (obj.model !== undefined && obj.model !== null) {
    if (typeof obj.model !== "string") {
      if (opts?.strict) throw new ActionChainValidationError("backend.model", "must be a string");
    } else {
      const m = obj.model.trim().slice(0, ACTION_CHAIN_MAX_MODEL_CHARS);
      if (m) model = m;
    }
  }

  // Only accept uppercase env-var identifiers — never accept raw secrets or tokens!
  let apiKeyEnv: string | undefined;
  if (obj.apiKeyEnv !== undefined && obj.apiKeyEnv !== null && String(obj.apiKeyEnv).trim() !== "") {
    if (typeof obj.apiKeyEnv !== "string" || !VALID_ENV_NAME_RE.test(obj.apiKeyEnv.trim())) {
      if (opts?.strict) {
        throw new ActionChainValidationError(
          "backend.apiKeyEnv",
          "must be an environment variable name (e.g. DECISION_API_KEY), never a raw secret",
        );
      }
    } else {
      apiKeyEnv = obj.apiKeyEnv.trim().slice(0, ACTION_CHAIN_MAX_ENV_NAME_CHARS);
    }
  }

  let apiTimeoutMs: number | undefined;
  if (obj.apiTimeoutMs !== undefined && obj.apiTimeoutMs !== null) {
    if (opts?.strict) {
      apiTimeoutMs = clampInt(
        obj.apiTimeoutMs,
        ACTION_CHAIN_API_TIMEOUT_MS,
        ACTION_CHAIN_MIN_API_TIMEOUT_MS,
        ACTION_CHAIN_MAX_API_TIMEOUT_MS,
        "backend.apiTimeoutMs",
      );
    } else if (typeof obj.apiTimeoutMs === "number" && Number.isFinite(obj.apiTimeoutMs)) {
      apiTimeoutMs = Math.max(
        ACTION_CHAIN_MIN_API_TIMEOUT_MS,
        Math.min(ACTION_CHAIN_MAX_API_TIMEOUT_MS, Math.round(obj.apiTimeoutMs)),
      );
    }
  }

  let thinkMode: DecisionThinkMode | undefined;
  if (obj.thinkMode !== undefined && obj.thinkMode !== null) {
    if (typeof obj.thinkMode === "string" && THINK_MODE_SET.has(obj.thinkMode)) {
      thinkMode = obj.thinkMode as DecisionThinkMode;
    } else if (opts?.strict) {
      throw new ActionChainValidationError(
        "backend.thinkMode",
        `must be one of ${DECISION_THINK_MODES.join(", ")}`,
      );
    }
  }

  let gate: number | undefined;
  if (obj.gate !== undefined && obj.gate !== null) {
    if (opts?.strict) {
      gate = clampFloat(obj.gate, ACTION_CHAIN_DEFAULT_AUTOTHINK_GATE, ACTION_CHAIN_MIN_GATE, ACTION_CHAIN_MAX_GATE, "backend.gate");
    } else if (typeof obj.gate === "number" && Number.isFinite(obj.gate)) {
      gate = Math.max(ACTION_CHAIN_MIN_GATE, Math.min(ACTION_CHAIN_MAX_GATE, obj.gate));
    }
  }

  const bypassProxy = typeof obj.bypassProxy === "boolean" ? obj.bypassProxy : undefined;
  const supportsImages = typeof obj.supportsImages === "boolean" ? obj.supportsImages : undefined;
  let localAuthSource: string | undefined;
  if (typeof obj.localAuthSource === "string" && obj.localAuthSource.trim()) {
    const trimmed = obj.localAuthSource.trim();
    if (/^[a-z0-9._:/-]{1,96}$/i.test(trimmed) && !/^(?:sk-|AIza|ghp_|xox[baprs]-)/i.test(trimmed)) {
      localAuthSource = trimmed;
    }
  }

  return {
    provider,
    ...(baseUrl ? { baseUrl } : {}),
    ...(model ? { model } : {}),
    ...(apiKeyEnv ? { apiKeyEnv } : {}),
    ...(localAuthSource ? { localAuthSource } : {}),
    ...(apiTimeoutMs !== undefined ? { apiTimeoutMs } : {}),
    ...(thinkMode ? { thinkMode } : {}),
    ...(gate !== undefined ? { gate } : {}),
    ...(bypassProxy !== undefined ? { bypassProxy } : {}),
    ...(supportsImages !== undefined ? { supportsImages } : {}),
  };
}

function validatePoint(raw: unknown, field: string): ActionChainPoint | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new ActionChainValidationError(field, "must be { x, y }");
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj.x !== "number" || !Number.isFinite(obj.x) || typeof obj.y !== "number" || !Number.isFinite(obj.y)) {
    throw new ActionChainValidationError(field, "x and y must be finite numbers");
  }
  return { x: obj.x, y: obj.y };
}

function validateDragDelta(raw: unknown, field: string): ActionChainDragDelta | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new ActionChainValidationError(field, "must be { dx, dy }");
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj.dx !== "number" || !Number.isFinite(obj.dx) || typeof obj.dy !== "number" || !Number.isFinite(obj.dy)) {
    throw new ActionChainValidationError(field, "dx and dy must be finite numbers");
  }
  return { dx: obj.dx, dy: obj.dy };
}

function validateScrollDelta(raw: unknown, field: string): ActionChainScrollDelta | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new ActionChainValidationError(field, "must be { dx?, dy? }");
  }
  const obj = raw as Record<string, unknown>;
  const dx = clampInt(obj.dx, 0, -ACTION_CHAIN_MAX_SCROLL_DELTA, ACTION_CHAIN_MAX_SCROLL_DELTA, `${field}.dx`);
  const dy = clampInt(obj.dy, 0, -ACTION_CHAIN_MAX_SCROLL_DELTA, ACTION_CHAIN_MAX_SCROLL_DELTA, `${field}.dy`);
  return { dx, dy };
}

function validateModifiers(raw: unknown, field: string): string[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw)) {
    throw new ActionChainValidationError(field, "must be an array of modifier strings");
  }
  const allowed = new Set(["Meta", "Control", "Alt", "Shift", "Cmd", "Ctrl", "Option", "Super"]);
  const out: string[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i];
    if (typeof item !== "string" || !allowed.has(item.trim())) {
      throw new ActionChainValidationError(`${field}[${i}]`, "unsupported keyboard modifier");
    }
    const clean = item.trim();
    if (!out.includes(clean)) out.push(clean);
  }
  return out.length > 0 ? out : undefined;
}

function validateChordKeys(raw: unknown, field: string): string[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw)) {
    throw new ActionChainValidationError(field, "must be an array of key strings");
  }
  if (raw.length > ACTION_CHAIN_MAX_CHORD_KEYS) {
    throw new ActionChainValidationError(
      field,
      `exceeds maximum chord keys (${ACTION_CHAIN_MAX_CHORD_KEYS})`,
    );
  }
  const out: string[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const k = cleanNonEmptyString(raw[i], 48, `${field}[${i}]`);
    if (!out.includes(k)) out.push(k);
  }
  return out.length > 0 ? out : undefined;
}

function validateMouseButton(raw: unknown, field: string): "left" | "right" | "middle" | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (raw === "left" || raw === "right" || raw === "middle") return raw;
  throw new ActionChainValidationError(field, 'must be "left", "right", or "middle"');
}

function validateMicroStep(raw: unknown, field: string): ActionChainMicroStep {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ActionChainValidationError(field, "must be an object");
  }
  const obj = raw as Record<string, unknown>;
  const actionId = cleanOptionalString(obj.actionId, ACTION_CHAIN_MAX_ID_CHARS, `${field}.actionId`);
  const rawKind = cleanOptionalString(obj.kind, 32, `${field}.kind`);
  if (!actionId && !rawKind) {
    throw new ActionChainValidationError(field, "must specify either actionId or kind");
  }
  if (actionId && !VALID_ACTION_ID_RE.test(actionId)) {
    throw new ActionChainValidationError(`${field}.actionId`, "contains invalid characters");
  }
  let kind: Exclude<ActionChainActionKind, "batch"> | undefined;
  if (rawKind) {
    if (rawKind === "batch" || !ACTION_KIND_SET.has(rawKind)) {
      throw new ActionChainValidationError(`${field}.kind`, `invalid microBatch step kind "${rawKind}"`);
    }
    kind = rawKind as Exclude<ActionChainActionKind, "batch">;
  }
  const rawTargetMode = cleanOptionalString(obj.targetMode, 24, `${field}.targetMode`);
  let targetMode: ActionChainTargetMode | undefined;
  if (rawTargetMode) {
    if (!TARGET_MODE_SET.has(rawTargetMode)) {
      throw new ActionChainValidationError(`${field}.targetMode`, `unsupported targetMode "${rawTargetMode}"`);
    }
    targetMode = rawTargetMode as ActionChainTargetMode;
  }
  const url = cleanOptionalString(obj.url, ACTION_CHAIN_MAX_URL_CHARS, `${field}.url`);
  if (url) validateSafeHttpUrl(url, `${field}.url`);
  const waitMs =
    obj.waitMs !== undefined
      ? clampInt(obj.waitMs, 0, 0, ACTION_CHAIN_MAX_WAIT_MS, `${field}.waitMs`)
      : undefined;
  const holdMs =
    obj.holdMs !== undefined
      ? clampInt(obj.holdMs, 0, 0, ACTION_CHAIN_MAX_HOLD_MS, `${field}.holdMs`)
      : undefined;
  const dragSteps =
    obj.dragSteps !== undefined
      ? clampInt(obj.dragSteps, 8, 1, ACTION_CHAIN_MAX_DRAG_STEPS, `${field}.dragSteps`)
      : undefined;
  const dragDurationMs =
    obj.dragDurationMs !== undefined
      ? clampInt(obj.dragDurationMs, 0, 0, ACTION_CHAIN_MAX_DRAG_DURATION_MS, `${field}.dragDurationMs`)
      : undefined;
  const keys = validateChordKeys(obj.keys, `${field}.keys`);
  const button = validateMouseButton(obj.button, `${field}.button`);

  return {
    ...(actionId ? { actionId } : {}),
    ...(kind ? { kind } : {}),
    ...(targetMode ? { targetMode } : {}),
    ...(cleanOptionalString(obj.refId, 48, `${field}.refId`) ? { refId: String(obj.refId).trim() } : {}),
    ...(cleanOptionalString(obj.slotKey, ACTION_CHAIN_MAX_ID_CHARS, `${field}.slotKey`) ? { slotKey: String(obj.slotKey).trim() } : {}),
    ...(cleanOptionalString(obj.text, ACTION_CHAIN_MAX_SLOT_VALUE_CHARS, `${field}.text`) ? { text: String(obj.text) } : {}),
    ...(cleanOptionalString(obj.key, 48, `${field}.key`) ? { key: String(obj.key).trim() } : {}),
    ...(keys ? { keys } : {}),
    ...(holdMs !== undefined ? { holdMs } : {}),
    ...(validateModifiers(obj.modifiers, `${field}.modifiers`) ? { modifiers: validateModifiers(obj.modifiers, `${field}.modifiers`) } : {}),
    ...(button ? { button } : {}),
    ...(url ? { url } : {}),
    ...(cleanOptionalString(obj.appName, 120, `${field}.appName`) ? { appName: String(obj.appName).trim() } : {}),
    ...(validateScrollDelta(obj.scrollDelta, `${field}.scrollDelta`) ? { scrollDelta: validateScrollDelta(obj.scrollDelta, `${field}.scrollDelta`) } : {}),
    ...(validateDragDelta(obj.dragDelta, `${field}.dragDelta`) ? { dragDelta: validateDragDelta(obj.dragDelta, `${field}.dragDelta`) } : {}),
    ...(dragSteps !== undefined ? { dragSteps } : {}),
    ...(dragDurationMs !== undefined ? { dragDurationMs } : {}),
    ...(validatePoint(obj.point, `${field}.point`) ? { point: validatePoint(obj.point, `${field}.point`) } : {}),
    ...(waitMs !== undefined ? { waitMs } : {}),
  };
}

function validateActionDefs(rawActions: unknown, mode: "desktop" | "browser"): ActionChainActionDef[] {
  if (rawActions === undefined || rawActions === null) {
    const presets = mode === "browser" ? DEFAULT_BROWSER_ACTION_CHAIN_PRESETS : DEFAULT_DESKTOP_ACTION_CHAIN_PRESETS;
    return presets.map((a) => ({ ...a }));
  }
  if (!Array.isArray(rawActions)) {
    throw new ActionChainValidationError("actions", "must be an array of action definitions");
  }
  if (rawActions.length === 0) {
    const presets = mode === "browser" ? DEFAULT_BROWSER_ACTION_CHAIN_PRESETS : DEFAULT_DESKTOP_ACTION_CHAIN_PRESETS;
    return presets.map((a) => ({ ...a }));
  }
  if (rawActions.length > ACTION_CHAIN_MAX_ACTIONS) {
    throw new ActionChainValidationError(
      "actions",
      `exceeds maximum allowed actions (${ACTION_CHAIN_MAX_ACTIONS})`,
    );
  }

  const out: ActionChainActionDef[] = [];
  const seenIds = new Set<string>();

  for (let i = 0; i < rawActions.length; i += 1) {
    const item = rawActions[i];
    const field = `actions[${i}]`;
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new ActionChainValidationError(field, "must be an object");
    }
    const obj = item as Record<string, unknown>;
    const id = cleanNonEmptyString(obj.id, ACTION_CHAIN_MAX_ID_CHARS, `${field}.id`);
    if (!VALID_ACTION_ID_RE.test(id)) {
      throw new ActionChainValidationError(`${field}.id`, `invalid action id "${id}"`);
    }
    if (id === "none") {
      throw new ActionChainValidationError(`${field}.id`, '"none" is reserved for OOD fallback');
    }
    if (seenIds.has(id)) {
      throw new ActionChainValidationError(`${field}.id`, `duplicate action id "${id}"`);
    }
    seenIds.add(id);

    const kindRaw = cleanNonEmptyString(obj.kind, 32, `${field}.kind`);
    if (!ACTION_KIND_SET.has(kindRaw)) {
      throw new ActionChainValidationError(`${field}.kind`, `unsupported kind "${kindRaw}"`);
    }
    const kind = kindRaw as ActionChainActionKind;
    const label = cleanNonEmptyString(obj.label, ACTION_CHAIN_MAX_LABEL_CHARS, `${field}.label`);
    const description = cleanOptionalString(obj.description, ACTION_CHAIN_MAX_DESC_CHARS, `${field}.description`);

    const targetModeRaw = cleanOptionalString(obj.targetMode, 24, `${field}.targetMode`);
    let targetMode: ActionChainTargetMode | undefined;
    if (targetModeRaw) {
      if (!TARGET_MODE_SET.has(targetModeRaw)) {
        throw new ActionChainValidationError(`${field}.targetMode`, `unsupported targetMode "${targetModeRaw}"`);
      }
      targetMode = targetModeRaw as ActionChainTargetMode;
    }

    const slotKey = cleanOptionalString(obj.slotKey, ACTION_CHAIN_MAX_ID_CHARS, `${field}.slotKey`);
    const key = cleanOptionalString(obj.key, 48, `${field}.key`);
    const keys = validateChordKeys(obj.keys, `${field}.keys`);
    const holdMs =
      obj.holdMs !== undefined
        ? clampInt(obj.holdMs, 0, 0, ACTION_CHAIN_MAX_HOLD_MS, `${field}.holdMs`)
        : undefined;
    const modifiers = validateModifiers(obj.modifiers, `${field}.modifiers`);
    const button = validateMouseButton(obj.button, `${field}.button`);
    const text = obj.text !== undefined ? cleanOptionalString(obj.text, ACTION_CHAIN_MAX_SLOT_VALUE_CHARS, `${field}.text`) : undefined;
    const url = cleanOptionalString(obj.url, ACTION_CHAIN_MAX_URL_CHARS, `${field}.url`);
    if (url) validateSafeHttpUrl(url, `${field}.url`);
    const appName = cleanOptionalString(obj.appName, 120, `${field}.appName`);
    const scrollDelta = validateScrollDelta(obj.scrollDelta, `${field}.scrollDelta`);
    const dragDelta = validateDragDelta(obj.dragDelta, `${field}.dragDelta`);
    const dragSteps =
      obj.dragSteps !== undefined
        ? clampInt(obj.dragSteps, 8, 1, ACTION_CHAIN_MAX_DRAG_STEPS, `${field}.dragSteps`)
        : undefined;
    const dragDurationMs =
      obj.dragDurationMs !== undefined
        ? clampInt(obj.dragDurationMs, 0, 0, ACTION_CHAIN_MAX_DRAG_DURATION_MS, `${field}.dragDurationMs`)
        : undefined;
    const point = validatePoint(obj.point, `${field}.point`);
    const waitMs =
      obj.waitMs !== undefined
        ? clampInt(obj.waitMs, 0, 0, ACTION_CHAIN_MAX_WAIT_MS, `${field}.waitMs`)
        : undefined;

    let microBatch: ActionChainMicroStep[] | undefined;
    if (obj.microBatch !== undefined) {
      if (!Array.isArray(obj.microBatch) || obj.microBatch.length === 0) {
        throw new ActionChainValidationError(`${field}.microBatch`, "must be a non-empty array");
      }
      if (obj.microBatch.length > ACTION_CHAIN_MAX_MICRO_BATCH_STEPS) {
        throw new ActionChainValidationError(
          `${field}.microBatch`,
          `exceeds maximum microBatch steps (${ACTION_CHAIN_MAX_MICRO_BATCH_STEPS})`,
        );
      }
      microBatch = obj.microBatch.map((step, sIdx) => validateMicroStep(step, `${field}.microBatch[${sIdx}]`));
    } else if (kind === "batch") {
      throw new ActionChainValidationError(`${field}.microBatch`, 'kind "batch" requires a non-empty microBatch');
    }

    if (obj.risky !== undefined && typeof obj.risky !== "boolean") {
      throw new ActionChainValidationError(`${field}.risky`, "must be a boolean");
    }
    if (obj.allowDestructive !== undefined && typeof obj.allowDestructive !== "boolean") {
      throw new ActionChainValidationError(`${field}.allowDestructive`, "must be a boolean");
    }

    out.push({
      id,
      kind,
      label,
      ...(description ? { description } : {}),
      ...(targetMode ? { targetMode } : {}),
      ...(slotKey ? { slotKey } : {}),
      ...(key ? { key } : {}),
      ...(keys ? { keys } : {}),
      ...(holdMs !== undefined ? { holdMs } : {}),
      ...(modifiers ? { modifiers } : {}),
      ...(button ? { button } : {}),
      ...(text !== undefined ? { text } : {}),
      ...(url ? { url } : {}),
      ...(appName ? { appName } : {}),
      ...(scrollDelta ? { scrollDelta } : {}),
      ...(dragDelta ? { dragDelta } : {}),
      ...(dragSteps !== undefined ? { dragSteps } : {}),
      ...(dragDurationMs !== undefined ? { dragDurationMs } : {}),
      ...(point ? { point } : {}),
      ...(waitMs !== undefined ? { waitMs } : {}),
      ...(microBatch ? { microBatch } : {}),
      ...(obj.risky === true ? { risky: true } : {}),
      ...(obj.allowDestructive === true ? { allowDestructive: true } : {}),
    });
  }

  // Verify microBatch actionId references exist, have no cycles, and respect max nesting depth.
  const byId = new Map(out.map((a) => [a.id, a]));
  const checkBatchGraph = (actionId: string, stack: string[], depth: number): void => {
    const def = byId.get(actionId);
    if (!def?.microBatch) return;
    if (depth > ACTION_CHAIN_MAX_MICRO_BATCH_DEPTH) {
      throw new ActionChainValidationError(
        `actions.${actionId}.microBatch`,
        `exceeds maximum nesting depth (${ACTION_CHAIN_MAX_MICRO_BATCH_DEPTH})`,
      );
    }
    for (const step of def.microBatch) {
      if (!step.actionId) continue;
      if (!byId.has(step.actionId)) {
        throw new ActionChainValidationError(
          `actions.${actionId}.microBatch`,
          `references unknown actionId "${step.actionId}"`,
        );
      }
      if (stack.includes(step.actionId)) {
        throw new ActionChainValidationError(
          `actions.${actionId}.microBatch`,
          `cyclic microBatch reference detected: ${[...stack, step.actionId].join(" -> ")}`,
        );
      }
      checkBatchGraph(step.actionId, [...stack, step.actionId], depth + 1);
    }
  };
  for (const def of out) {
    if (def.microBatch) {
      checkBatchGraph(def.id, [def.id], 1);
    }
  }

  return out;
}

/**
 * Validates and normalizes `ActionChainRunParams` into a strict runtime execution spec.
 * Rejects malformed goals, cyclic/over-limit action schemas, and invalid budgets.
 */
export function validateAndNormalizeActionChainParams(raw: unknown): NormalizedActionChainRun {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ActionChainValidationError("params", "must be an object containing goal (and optional actions)");
  }
  const obj = raw as Record<string, unknown>;

  // 1. Normalize goal
  const rawGoal = obj.goal;
  let goalObj: ActionChainStructuredGoal;
  if (typeof rawGoal === "string") {
    goalObj = { objective: cleanNonEmptyString(rawGoal, ACTION_CHAIN_MAX_OBJECTIVE_CHARS, "goal") };
  } else if (rawGoal && typeof rawGoal === "object" && !Array.isArray(rawGoal)) {
    const g = rawGoal as Record<string, unknown>;
    const objective = cleanNonEmptyString(g.objective, ACTION_CHAIN_MAX_OBJECTIVE_CHARS, "goal.objective");
    const doneCriteria = cleanOptionalString(g.doneCriteria, ACTION_CHAIN_MAX_CRITERIA_CHARS, "goal.doneCriteria");
    const antiCriteria = cleanOptionalString(g.antiCriteria, ACTION_CHAIN_MAX_CRITERIA_CHARS, "goal.antiCriteria");

    const textSlots: Record<string, string> = {};
    if (g.textSlots !== undefined) {
      if (!g.textSlots || typeof g.textSlots !== "object" || Array.isArray(g.textSlots)) {
        throw new ActionChainValidationError("goal.textSlots", "must be a key-value string map");
      }
      const entries = Object.entries(g.textSlots as Record<string, unknown>);
      if (entries.length > ACTION_CHAIN_MAX_TEXT_SLOTS) {
        throw new ActionChainValidationError(
          "goal.textSlots",
          `exceeds maximum text slots (${ACTION_CHAIN_MAX_TEXT_SLOTS})`,
        );
      }
      for (const [k, v] of entries) {
        const cleanK = cleanNonEmptyString(k, ACTION_CHAIN_MAX_ID_CHARS, `goal.textSlots.${k}`);
        if (typeof v !== "string") {
          throw new ActionChainValidationError(`goal.textSlots.${cleanK}`, "slot value must be a string");
        }
        if (v.length > ACTION_CHAIN_MAX_SLOT_VALUE_CHARS) {
          throw new ActionChainValidationError(
            `goal.textSlots.${cleanK}`,
            `exceeds max length (${ACTION_CHAIN_MAX_SLOT_VALUE_CHARS})`,
          );
        }
        textSlots[cleanK] = v;
      }
    }

    let verifyExpect: ActionChainVerifyExpect | undefined;
    if (g.verifyExpect !== undefined) {
      if (!g.verifyExpect || typeof g.verifyExpect !== "object" || Array.isArray(g.verifyExpect)) {
        throw new ActionChainValidationError("goal.verifyExpect", "must be an object");
      }
      const ve = g.verifyExpect as Record<string, unknown>;
      verifyExpect = {
        ...(cleanOptionalString(ve.appNameContains, 120, "goal.verifyExpect.appNameContains")
          ? { appNameContains: String(ve.appNameContains).trim() }
          : {}),
        ...(cleanOptionalString(ve.windowTitleContains, 200, "goal.verifyExpect.windowTitleContains")
          ? { windowTitleContains: String(ve.windowTitleContains).trim() }
          : {}),
        ...(cleanOptionalString(ve.urlContains, 256, "goal.verifyExpect.urlContains")
          ? { urlContains: String(ve.urlContains).trim() }
          : {}),
        ...(cleanOptionalString(ve.visibleTextContains, 240, "goal.verifyExpect.visibleTextContains")
          ? { visibleTextContains: String(ve.visibleTextContains).trim() }
          : {}),
        ...(cleanOptionalString(ve.absentTextContains, 240, "goal.verifyExpect.absentTextContains")
          ? { absentTextContains: String(ve.absentTextContains).trim() }
          : {}),
      };
    }

    const sp =
      g.safetyPolicy && typeof g.safetyPolicy === "object" && !Array.isArray(g.safetyPolicy)
        ? (g.safetyPolicy as Record<string, unknown>)
        : undefined;
    const extraRiskKeywords: string[] = [];
    if (sp?.extraRiskKeywords !== undefined) {
      if (!Array.isArray(sp.extraRiskKeywords)) {
        throw new ActionChainValidationError("goal.safetyPolicy.extraRiskKeywords", "must be an array of strings");
      }
      for (const kw of sp.extraRiskKeywords.slice(0, ACTION_CHAIN_MAX_EXTRA_RISK_KEYWORDS)) {
        if (typeof kw === "string" && kw.trim()) {
          extraRiskKeywords.push(kw.trim().slice(0, 64));
        }
      }
    }

    goalObj = {
      objective,
      ...(doneCriteria ? { doneCriteria } : {}),
      ...(antiCriteria ? { antiCriteria } : {}),
      ...(verifyExpect ? { verifyExpect } : {}),
      textSlots,
      ...(g.maxSteps !== undefined
        ? { maxSteps: clampInt(g.maxSteps, ACTION_CHAIN_DEFAULT_MAX_STEPS, ACTION_CHAIN_MIN_STEPS, ACTION_CHAIN_MAX_STEPS, "goal.maxSteps") }
        : {}),
      ...(g.maxWallMs !== undefined
        ? { maxWallMs: clampInt(g.maxWallMs, ACTION_CHAIN_DEFAULT_MAX_WALL_MS, ACTION_CHAIN_MIN_WALL_MS, ACTION_CHAIN_MAX_WALL_MS, "goal.maxWallMs") }
        : {}),
      safetyPolicy: {
        blockDestructive: sp?.blockDestructive !== false,
        allowDestructive: sp?.allowDestructive === true,
        blockPayment: sp?.blockPayment !== false,
        blockAuthOrPassword: sp?.blockAuthOrPassword !== false,
        blockExternalSend: sp?.blockExternalSend !== false,
        requireWindowFocusMatch: sp?.requireWindowFocusMatch !== false,
        mouseWinsAbort: sp?.mouseWinsAbort !== false,
        restoreCursorOnDone: sp?.restoreCursorOnDone === true,
        extraRiskKeywords,
      },
    };
  } else {
    throw new ActionChainValidationError("goal", "must be a non-empty string or structured goal object");
  }

  // 2. Normalize target (desktop first-class default)
  const rawTarget = obj.target;
  let targetMode: "desktop" | "browser" = "desktop";
  let targetExtras: Omit<ActionChainTargetConfig, "mode"> = {};
  if (rawTarget !== undefined && rawTarget !== null) {
    if (typeof rawTarget !== "object" || Array.isArray(rawTarget)) {
      throw new ActionChainValidationError(
        "target",
        'must be an object (not a string or array). Use {"mode":"desktop","appName":"<AppName>"} or {"mode":"browser"}. Minimal valid JSON example: {"goal":"点击开始按钮","target":{"mode":"desktop","appName":"Finder"}}',
      );
    }
    const t = rawTarget as Record<string, unknown>;
    if (t.mode !== undefined) {
      if (t.mode !== "desktop" && t.mode !== "browser") {
        throw new ActionChainValidationError(
          "target.mode",
          'must be "desktop" or "browser", e.g. {"mode":"desktop","appName":"Finder"}',
        );
      }
      targetMode = t.mode;
    }
    const targetUrl = cleanOptionalString(t.url, ACTION_CHAIN_MAX_URL_CHARS, "target.url");
    if (targetUrl) validateSafeHttpUrl(targetUrl, "target.url");
    targetExtras = {
      ...(cleanOptionalString(t.appName, 120, "target.appName") ? { appName: String(t.appName).trim() } : {}),
      ...(cleanOptionalString(t.windowId, 120, "target.windowId") ? { windowId: String(t.windowId).trim() } : {}),
      ...(cleanOptionalString(t.displayId, 64, "target.displayId") ? { displayId: String(t.displayId).trim() } : {}),
      ...(cleanOptionalString(t.target, 120, "target.target") ? { target: String(t.target).trim() } : {}),
      ...(cleanOptionalString(t.spaceId, 64, "target.spaceId") ? { spaceId: String(t.spaceId).trim() } : {}),
      ...(cleanOptionalString(t.page, 32, "target.page") ? { page: String(t.page).trim() } : {}),
      ...(targetUrl ? { url: targetUrl } : {}),
    };
  }

  // 3. Normalize actions
  const actions = validateActionDefs(obj.actions, targetMode);

  // 4. Normalize backend & budgets
  const backend =
    obj.backend !== undefined && obj.backend !== null
      ? (sanitizeDecisionBackendConfig(obj.backend, { strict: true }) ?? { provider: "mock" as const })
      : { provider: "mock" as const };

  const rawBudgets =
    obj.budgets && typeof obj.budgets === "object" && !Array.isArray(obj.budgets)
      ? (obj.budgets as Record<string, unknown>)
      : {};
  const maxSteps = clampInt(
    rawBudgets.maxSteps ?? goalObj.maxSteps,
    ACTION_CHAIN_DEFAULT_MAX_STEPS,
    ACTION_CHAIN_MIN_STEPS,
    ACTION_CHAIN_MAX_STEPS,
    "budgets.maxSteps",
  );
  const maxWallMs = clampInt(
    rawBudgets.maxWallMs ?? goalObj.maxWallMs,
    ACTION_CHAIN_DEFAULT_MAX_WALL_MS,
    ACTION_CHAIN_MIN_WALL_MS,
    ACTION_CHAIN_MAX_WALL_MS,
    "budgets.maxWallMs",
  );
  const apiTimeoutMs = clampInt(
    rawBudgets.apiTimeoutMs ?? backend.apiTimeoutMs,
    ACTION_CHAIN_API_TIMEOUT_MS,
    ACTION_CHAIN_MIN_API_TIMEOUT_MS,
    ACTION_CHAIN_MAX_API_TIMEOUT_MS,
    "budgets.apiTimeoutMs",
  );
  const confEscalateFloor = clampFloat(
    rawBudgets.confEscalateFloor,
    ACTION_CHAIN_CONF_ESCALATE_FLOOR,
    ACTION_CHAIN_MIN_GATE,
    ACTION_CHAIN_MAX_GATE,
    "budgets.confEscalateFloor",
  );

  let tacticalPlanner: ActionChainTacticalPlannerConfig | undefined;
  if (obj.tacticalPlanner !== undefined && obj.tacticalPlanner !== null) {
    if (typeof obj.tacticalPlanner !== "object" || Array.isArray(obj.tacticalPlanner)) {
      throw new ActionChainValidationError("tacticalPlanner", "must be an object");
    }
    const tp = obj.tacticalPlanner as Record<string, unknown>;
    if (tp.enabled !== undefined && typeof tp.enabled !== "boolean") {
      throw new ActionChainValidationError("tacticalPlanner.enabled", "must be a boolean");
    }
    const tpBaseUrlRaw = cleanOptionalString(tp.baseUrl, ACTION_CHAIN_MAX_URL_CHARS, "tacticalPlanner.baseUrl");
    const tpBaseUrl = tpBaseUrlRaw ? validateSafeHttpUrl(tpBaseUrlRaw, "tacticalPlanner.baseUrl") : undefined;
    const tpModel = cleanOptionalString(tp.model, ACTION_CHAIN_MAX_MODEL_CHARS, "tacticalPlanner.model");
    let tpApiKeyEnv: string | undefined;
    if (tp.apiKeyEnv !== undefined && tp.apiKeyEnv !== null && String(tp.apiKeyEnv).trim() !== "") {
      if (typeof tp.apiKeyEnv !== "string" || !VALID_ENV_NAME_RE.test(tp.apiKeyEnv.trim())) {
        throw new ActionChainValidationError(
          "tacticalPlanner.apiKeyEnv",
          "must be an environment variable name (e.g. ACTION_CHAIN_LLM_API_KEY), never a raw secret",
        );
      }
      tpApiKeyEnv = tp.apiKeyEnv.trim().slice(0, ACTION_CHAIN_MAX_ENV_NAME_CHARS);
    }
    const tpTimeoutMs =
      tp.timeoutMs !== undefined
        ? clampInt(
            tp.timeoutMs,
            ACTION_CHAIN_API_TIMEOUT_MS,
            ACTION_CHAIN_MIN_API_TIMEOUT_MS,
            ACTION_CHAIN_MAX_API_TIMEOUT_MS,
            "tacticalPlanner.timeoutMs",
          )
        : undefined;
    tacticalPlanner = {
      enabled: tp.enabled !== false,
      ...(tpBaseUrl ? { baseUrl: tpBaseUrl } : {}),
      ...(tpModel ? { model: tpModel } : {}),
      ...(tpApiKeyEnv ? { apiKeyEnv: tpApiKeyEnv } : {}),
      ...(tpTimeoutMs !== undefined ? { timeoutMs: tpTimeoutMs } : {}),
      ...(typeof tp.bypassProxy === "boolean" ? { bypassProxy: tp.bypassProxy } : {}),
      ...(typeof tp.fallbackOnError === "boolean" ? { fallbackOnError: tp.fallbackOnError } : {}),
    };
  }

  const runId =
    cleanOptionalString(obj.runId, 64, "runId") ??
    `ac_${Date.now().toString(36)}_${Math.floor(performance.now() * 1000).toString(36)}`;

  const sp = goalObj.safetyPolicy;
  return {
    runId,
    goal: {
      objective: goalObj.objective,
      doneCriteria:
        goalObj.doneCriteria ??
        `The objective "${goalObj.objective}" is clearly completed on the current screen/window state.`,
      antiCriteria:
        goalObj.antiCriteria ??
        "The objective is still in progress, blocked by a dialog, or showing an intermediate state.",
      ...(goalObj.verifyExpect ? { verifyExpect: goalObj.verifyExpect } : {}),
      textSlots: goalObj.textSlots ?? {},
      maxSteps,
      maxWallMs,
      safetyPolicy: {
        blockDestructive: sp?.blockDestructive !== false,
        allowDestructive: sp?.allowDestructive === true,
        blockPayment: sp?.blockPayment !== false,
        blockAuthOrPassword: sp?.blockAuthOrPassword !== false,
        blockExternalSend: sp?.blockExternalSend !== false,
        requireWindowFocusMatch: sp?.requireWindowFocusMatch !== false,
        mouseWinsAbort: sp?.mouseWinsAbort !== false,
        restoreCursorOnDone: sp?.restoreCursorOnDone === true,
        extraRiskKeywords: sp?.extraRiskKeywords ?? [],
      },
    },
    actions,
    target: { mode: targetMode, ...targetExtras },
    backend: { ...backend, apiTimeoutMs },
    ...(tacticalPlanner ? { tacticalPlanner } : {}),
    budgets: { maxSteps, maxWallMs, apiTimeoutMs, confEscalateFloor },
  };
}
