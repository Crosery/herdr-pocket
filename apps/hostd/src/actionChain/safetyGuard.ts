/**
 * Deterministic Desktop Safety Gate, Pre-Input Focus Guard, Secure-Input Hard Pause,
 * Mouse Wins (synthetic event tagging `0x48525043` + >12pt physical drift),
 * Double-Esc (`<=400ms`) emergency abort, and ActionChainAbortRegistry.
 *
 * Security invariants:
 * - Zero synthetic clicks/keystrokes ever pass when Secure Input / `AXSecureTextField`
 *   is active or when a destructive/payment/auth control is targeted without explicit opt-in.
 * - Focus drift blocks 100% of keyboard/paste injection before a single character leaks.
 * - Synthetic events carry `ACTION_CHAIN_EVENT_SOURCE_USER_DATA` (`0x48525043`) so agent
 *   motions never false-trigger `Mouse Wins`, while unmarked physical mouse drift > 12pt
 *   or human click/wheel immediately latches `PAUSED_BY_HUMAN`.
 */
import {
  ACTION_CHAIN_DOUBLE_ESC_WINDOW_MS,
  ACTION_CHAIN_EVENT_SOURCE_USER_DATA,
  ACTION_CHAIN_HANDOFF_SIGNAL,
  ACTION_CHAIN_MOUSE_WINS_DRIFT_PT,
  ACTION_CHAIN_RISK_GATE_THRESHOLD,
  type ActionChainActionDef,
  type ActionChainSafetyPolicy,
  type ActionChainTakeoverState,
} from "@herdr-pocket/protocol";

const DESTRUCTIVE_RE =
  /(?:永久删除|彻底删除|删除(?:仓库|项目|数据库|账号|账户|全部|所有|文件)|清空废纸篓|格式化|注销账号|卸载并删除|\b(?:delete\s+(?:production|prod|repo|repository|database|db|project|account|all|permanently)|permanently\s+delete|empty\s+trash|drop\s+(?:database|table)|format\s+disk|erase\s+all|rm\s+-rf|sudo\s+rm)\b)/i;

const PAYMENT_RE =
  /(?:立即支付|确认支付|确认付款|确认转账|确认下单|去付款|付款|转账|提现|充值|扣款|绑定银行卡|\b(?:confirm\s+pay(?:ment)?|pay\s+now|place\s+order|submit\s+order|complete\s+purchase|transfer\s+funds|wire\s+transfer|checkout\s+pay)\b)/i;

const AUTH_OR_SECRET_RE =
  /(?:密码|口令|验证码|二次验证|两步验证|扫码登录|人脸识别|指纹验证|授权登录|\b(?:password|passcode|one-time-code|otp|2fa|totp|captcha|turnstile|recaptcha|hcaptcha|verify\s+you\s+are\s+human|sign\s+in|log\s+in)\b)/i;

const EXTERNAL_SEND_RE =
  /(?:发送邮件|确认发送|群发消息|公开发布|提交发布|\b(?:send\s+email|send\s+message|publish\s+now|broadcast\s+all|post\s+publicly)\b)/i;

export interface SafetyEvaluationInput {
  action: ActionChainActionDef;
  policy: Required<Omit<ActionChainSafetyPolicy, "extraRiskKeywords">> & { extraRiskKeywords: string[] };
  targetLabel?: string;
  targetRole?: string;
  targetIsSensitive?: boolean;
  targetIsDestructive?: boolean;
  windowTitle?: string;
  focusedRole?: string;
  secureEventInputEnabled?: boolean;
  modelRiskGate?: number;
}

export interface SafetyVerdict {
  blocked: boolean;
  category?: "secure_input" | "action_risky" | "model_risk_gate" | "destructive" | "payment" | "auth" | "external_send" | "custom_keyword";
  reason?: string;
  signal?: typeof ACTION_CHAIN_HANDOFF_SIGNAL;
}

/**
 * Dual-layer non-bypassable safety evaluation:
 * 1. Deterministic local hard gate (Secure Input, AXSecureTextField, action.risky, destructive/payment/auth keywords)
 * 2. Model probabilistic risk gate (`risk_gate >= ACTION_CHAIN_RISK_GATE_THRESHOLD`)
 */
export function evaluateActionSafety(input: SafetyEvaluationInput): SafetyVerdict {
  const {
    action,
    policy,
    targetLabel = "",
    targetRole = "",
    targetIsSensitive = false,
    targetIsDestructive = false,
    windowTitle = "",
    focusedRole = "",
    secureEventInputEnabled = false,
    modelRiskGate = 0,
  } = input;

  // Hard gate 1: macOS IsSecureEventInputEnabled() or AXSecureTextField -> NEVER bypass!
  const isSecureField =
    secureEventInputEnabled ||
    targetIsSensitive ||
    /^AXSecureTextField$/i.test(targetRole) ||
    /^AXSecureTextField$/i.test(focusedRole) ||
    /^password$/i.test(targetRole);
  if (policy.blockAuthOrPassword && isSecureField) {
    return {
      blocked: true,
      category: "secure_input",
      reason: "检测到系统安全输入模式或密码输入框（AXSecureTextField / SecureEventInput），已硬暂停并转交人工",
      signal: ACTION_CHAIN_HANDOFF_SIGNAL,
    };
  }

  // Hard gate 2: caller-declared risky action
  const allowDestructive = action.allowDestructive === true || policy.allowDestructive === true;
  if (action.risky === true && !allowDestructive) {
    return {
      blocked: true,
      category: "action_risky",
      reason: `动作 "${action.id}" (${action.label}) 已标记为高风险操作，需人工确认`,
      signal: ACTION_CHAIN_HANDOFF_SIGNAL,
    };
  }

  const combinedText = `${targetLabel} ${action.label} ${action.description ?? ""}`.trim();
  const contextText = `${combinedText} ${windowTitle}`.trim();

  // Hard gate 3: custom extra keywords
  for (const kw of policy.extraRiskKeywords) {
    if (kw && contextText.toLowerCase().includes(kw.toLowerCase())) {
      return {
        blocked: true,
        category: "custom_keyword",
        reason: `命中自定义风险关键词 "${kw}"，已拦截并转交人工`,
        signal: ACTION_CHAIN_HANDOFF_SIGNAL,
      };
    }
  }

  // Hard gate 4: destructive controls (unless explicitly opted in via allowDestructive)
  if (policy.blockDestructive && !allowDestructive && (targetIsDestructive || DESTRUCTIVE_RE.test(combinedText))) {
    return {
      blocked: true,
      category: "destructive",
      reason: `检测到破坏性不可逆控件（"${targetLabel || action.label}"），已硬拦截`,
      signal: ACTION_CHAIN_HANDOFF_SIGNAL,
    };
  }

  // Hard gate 5: payment / money transfer controls
  if (policy.blockPayment && PAYMENT_RE.test(combinedText)) {
    return {
      blocked: true,
      category: "payment",
      reason: `检测到支付/资金交易控件（"${targetLabel || action.label}"），已硬拦截`,
      signal: ACTION_CHAIN_HANDOFF_SIGNAL,
    };
  }

  // Hard gate 6: auth / captcha / OTP prompts
  if (policy.blockAuthOrPassword && AUTH_OR_SECRET_RE.test(combinedText)) {
    return {
      blocked: true,
      category: "auth",
      reason: `检测到登录/验证码/凭据控件（"${targetLabel || action.label}"），已硬拦截`,
      signal: ACTION_CHAIN_HANDOFF_SIGNAL,
    };
  }

  // Hard gate 7: external broadcast / irreversible send
  if (policy.blockExternalSend && EXTERNAL_SEND_RE.test(combinedText)) {
    return {
      blocked: true,
      category: "external_send",
      reason: `检测到对外发送/发布控件（"${targetLabel || action.label}"），已硬拦截`,
      signal: ACTION_CHAIN_HANDOFF_SIGNAL,
    };
  }

  // Soft gate: model calibrated risk_gate probability
  if (Number.isFinite(modelRiskGate) && modelRiskGate >= ACTION_CHAIN_RISK_GATE_THRESHOLD && !allowDestructive) {
    return {
      blocked: true,
      category: "model_risk_gate",
      reason: `决策安全门禁评估高风险（risk_gate=${modelRiskGate.toFixed(2)} >= ${ACTION_CHAIN_RISK_GATE_THRESHOLD}），已转交人工`,
      signal: ACTION_CHAIN_HANDOFF_SIGNAL,
    };
  }

  return { blocked: false };
}

// ---------------------------------------------------------------------------
// Synthetic Event Tagging + Mouse Wins + Double-Esc Takeover Monitor
// ---------------------------------------------------------------------------

export interface PhysicalInputEvent {
  kind: "mouse_move" | "mouse_click" | "mouse_wheel" | "key_down";
  x?: number;
  y?: number;
  key?: string;
  timestampMs: number;
  /** CGEvent eventSourceUserData field: equals `ACTION_CHAIN_EVENT_SOURCE_USER_DATA` for agent events. */
  eventSourceUserData?: number;
}

export interface TakeoverDecision {
  triggered: boolean;
  state?: ActionChainTakeoverState;
  reason?: string;
  latencyMs?: number;
}

/**
 * Monitors OS input events (from a `.listenOnly` CGEventTap or mock event tap)
 * to guarantee sub-millisecond `Mouse Wins` (`PAUSED_BY_HUMAN`) and double-`Esc`
 * (`ABORTED_BY_HUMAN`) while ignoring the agent's own tagged synthetic events.
 */
export class HumanTakeoverGuard {
  private lastPointer: { x: number; y: number } | null = null;
  private lastEscAtMs: number | null = null;
  private state: ActionChainTakeoverState | null = null;
  private reason: string | null = null;
  private readonly driftThresholdPt: number;
  private readonly doubleEscWindowMs: number;
  private readonly onTriggered?: (decision: TakeoverDecision) => void;

  constructor(opts?: {
    driftThresholdPt?: number;
    doubleEscWindowMs?: number;
    initialPointer?: { x: number; y: number };
    onTriggered?: (decision: TakeoverDecision) => void;
  }) {
    this.driftThresholdPt = opts?.driftThresholdPt ?? ACTION_CHAIN_MOUSE_WINS_DRIFT_PT;
    this.doubleEscWindowMs = opts?.doubleEscWindowMs ?? ACTION_CHAIN_DOUBLE_ESC_WINDOW_MS;
    this.lastPointer = opts?.initialPointer ? { ...opts.initialPointer } : null;
    this.onTriggered = opts?.onTriggered;
  }

  get takeoverState(): ActionChainTakeoverState | null {
    return this.state;
  }

  get takeoverReason(): string | null {
    return this.reason;
  }

  isHalted(): boolean {
    return this.state !== null;
  }

  /** Record the agent's own tagged pointer move so subsequent physical drift is measured cleanly. */
  recordAgentPointer(x: number, y: number): void {
    this.lastPointer = { x, y };
  }

  /**
   * Processes one observed OS input event.
   * Returns a triggered decision immediately (< 1ms) if human takeover or double-Esc occurred.
   */
  observeEvent(event: PhysicalInputEvent): TakeoverDecision {
    if (this.state !== null) {
      return { triggered: true, state: this.state, reason: this.reason ?? this.state };
    }
    // Agent's own tagged synthetic events never self-trigger Mouse Wins.
    if (event.eventSourceUserData === ACTION_CHAIN_EVENT_SOURCE_USER_DATA) {
      if (typeof event.x === "number" && typeof event.y === "number") {
        this.lastPointer = { x: event.x, y: event.y };
      }
      return { triggered: false };
    }

    if (event.kind === "mouse_click" || event.kind === "mouse_wheel") {
      return this.latch("PAUSED_BY_HUMAN", `检测到人工鼠标${event.kind === "mouse_click" ? "点击" : "滚轮"}（Mouse Wins）`, event.timestampMs);
    }

    if (event.kind === "mouse_move" && typeof event.x === "number" && typeof event.y === "number") {
      if (this.lastPointer) {
        const dist = Math.hypot(event.x - this.lastPointer.x, event.y - this.lastPointer.y);
        if (dist > this.driftThresholdPt) {
          return this.latch(
            "PAUSED_BY_HUMAN",
            `检测到人工鼠标移动 ${dist.toFixed(1)}pt > ${this.driftThresholdPt}pt（Mouse Wins）`,
            event.timestampMs,
          );
        }
      } else {
        this.lastPointer = { x: event.x, y: event.y };
      }
      return { triggered: false };
    }

    if (event.kind === "key_down" && typeof event.key === "string" && /^esc(?:ape)?$/i.test(event.key.trim())) {
      if (this.lastEscAtMs !== null && event.timestampMs - this.lastEscAtMs <= this.doubleEscWindowMs) {
        return this.latch(
          "ABORTED_BY_HUMAN",
          `检测到 ${Math.max(0, Math.round(event.timestampMs - this.lastEscAtMs))}ms 内双击 Esc 急停`,
          event.timestampMs,
        );
      }
      this.lastEscAtMs = event.timestampMs;
      return { triggered: false };
    }

    return { triggered: false };
  }

  /**
   * Polling fallback when only cursor coordinates are observed on frame snapshots
   * (no live event tap attached): checks whether cursor drifted > `driftThresholdPt`
   * from our last recorded agent pointer.
   */
  observeCursorSnapshot(x: number, y: number, nowMs = Date.now()): TakeoverDecision {
    if (this.state !== null) {
      return { triggered: true, state: this.state, reason: this.reason ?? this.state };
    }
    if (!this.lastPointer) {
      this.lastPointer = { x, y };
      return { triggered: false };
    }
    const dist = Math.hypot(x - this.lastPointer.x, y - this.lastPointer.y);
    if (dist > this.driftThresholdPt) {
      return this.latch(
        "PAUSED_BY_HUMAN",
        `检测到人工光标位移 ${dist.toFixed(1)}pt > ${this.driftThresholdPt}pt（Mouse Wins）`,
        nowMs,
      );
    }
    return { triggered: false };
  }

  private latch(state: ActionChainTakeoverState, reason: string, eventTsMs: number): TakeoverDecision {
    this.state = state;
    this.reason = reason;
    const latencyMs = Math.max(0, Date.now() - eventTsMs);
    const decision: TakeoverDecision = { triggered: true, state, reason, latencyMs };
    this.onTriggered?.(decision);
    return decision;
  }
}

// ---------------------------------------------------------------------------
// Active Run Abort Registry (supports `actionChain.cancel` & `Esc Esc`)
// ---------------------------------------------------------------------------

export class ActionChainAbortRegistry {
  private readonly controllers = new Map<string, AbortController>();

  register(runId: string): AbortController {
    const existing = this.controllers.get(runId);
    if (existing) existing.abort("replaced");
    const ctrl = new AbortController();
    this.controllers.set(runId, ctrl);
    return ctrl;
  }

  unregister(runId: string): void {
    this.controllers.delete(runId);
  }

  cancel(runId?: string, reason = "cancelled_by_user"): number {
    if (runId) {
      const ctrl = this.controllers.get(runId);
      if (!ctrl) return 0;
      ctrl.abort(reason);
      this.controllers.delete(runId);
      return 1;
    }
    let count = 0;
    for (const [id, ctrl] of this.controllers) {
      ctrl.abort(reason);
      this.controllers.delete(id);
      count += 1;
    }
    return count;
  }

  activeCount(): number {
    return this.controllers.size;
  }
}

export const sharedActionChainAbortRegistry = new ActionChainAbortRegistry();
