import {
  AUTO_RESUME_MAX_RETRIES, AUTO_RESUME_PROMPT, computeAutoResumeDelayMs, detectAutoResumeCandidate,
  isNonErrorSystemEvent, isPermanentAgentErrorKind, isPermanentErrorText, isRecoverableTransientErrorText,
  isSwarmWaitOutputText, isSwarmWaitToolName, isTurnEndedInPermanentError, isTurnParkedInSwarmWait,
  type Agent, type AutoResumeCandidate, type ConvEvent,
} from "@herdr-pocket/protocol";

const DEFAULT_TAIL_EVENT_LIMIT = 24;
const DEFAULT_USER_SEND_GUARD_MS = 2_000;
const MAX_HANDLED_DEDUP_KEYS = 2_000;

export interface TransientAutoResumeDeps {
  /** Whether background transient auto-resume is enabled (`!readOnly && restoreSettings.autoResume`). */
  enabled: () => boolean;
  /** Looks up the latest live snapshot for an agent by key. */
  getAgent: (agentKey: string) => Agent | undefined;
  /** Reads the trailing conversation events for a bound session key. */
  readSessionEvents: (sessionKey: string, limit: number) => Promise<readonly ConvEvent[]>;
  /** Returns true when a serialized send is already queued/draining for this agent. */
  hasQueuedSend?: (agentKey: string) => boolean;
  /** Sends the continuation prompt to the live agent via hostd's target-fenced send pipeline. */
  sendResumePrompt: (agent: Agent, prompt: string, candidate: AutoResumeCandidate) => Promise<void> | void;
  /** Optional structured logger for hostd diagnostics. */
  log?: (level: "info" | "warn", msg: string, data?: Record<string, unknown>) => void;
  /** Injectable clock and timer primitives for deterministic fake-timer unit tests. */
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (handle: ReturnType<typeof setTimeout>) => void;
  userSendGuardMs?: number;
  tailEventLimit?: number;
}

interface PendingResume {
  handle: ReturnType<typeof setTimeout>;
  sessionKey: string; errorId: string; attempt: number; scheduledAt: number; summary: string;
}

interface AgentResumeState {
  prevStatus?: Agent["status"]; prevSessionKey?: string; prevErrored?: boolean; prevStatusNote?: string;
  streak: number; lastHandledErrorId: string | null;
  lastUserSendAt: number; lastResumeSentAt: number;
  pending: PendingResume | null;
  probeInFlight: boolean; probeDirty: boolean; pendingEvalOnExit: boolean;
}

/**
 * Pure eligibility predicate for background daemon transient auto-resume.
 * Excludes shells, exited-to-shell tabs, dormant/quiet-restored sessions, working/unknown agents,
 * human-interactive blocked prompts, queued user input, and permanent auth/billing/quota states.
 */
export function isAgentEligibleForTransientResume(agent: Agent): boolean {
  if (agent.isShell || agent.exitedToShell || agent.dormant || agent.restoredQuiet) return false;
  if (agent.source !== "hc" && agent.source !== "herdr") return false;
  if (agent.subscreen || (typeof agent.queued === "number" && agent.queued > 0)) return false;
  if (agent.status === "working" || agent.status === "unknown") return false;
  if (agent.interaction || agent.statusKind) return false;
  if (agent.status === "blocked" && !agent.errored) return false;
  if (isPermanentAgentErrorKind(agent.errorKind)) return false;
  if (agent.statusNote && isPermanentErrorText(agent.statusNote)) return false;
  return true;
}

function buildScreenFallbackCandidate(agent: Agent): AutoResumeCandidate | null {
  if (!agent.errored || agent.interaction || agent.statusKind || isPermanentAgentErrorKind(agent.errorKind)) return null;
  const note = (agent.statusNote ?? "").trim();
  if (!note || !isRecoverableTransientErrorText(note)) return null;
  const summary = note.replace(/\s+/g, " ").trim().slice(0, 48);
  return { errorId: `screen:${agent.turn ?? 0}:${agent.statusSince ?? 0}:${agent.errorKind ?? "error"}:${summary}`, summary };
}

const dedupKey = (agentKey: string, sessionKey: string, errorId: string) => `${agentKey}\0${sessionKey}\0${errorId}`;

/**
 * Daemon-side background transient-error auto-resume engine (`hostd`).
 * Runs regardless of Desktop visibility/focus/Mobile usage, shares `@herdr-pocket/protocol`'s
 * classifier, enforces `(agentKey, sessionKey, errorId)` idempotency, yields to user input or
 * working state, and backs off `4s -> 8s -> 16s` up to `AUTO_RESUME_MAX_RETRIES` attempts.
 */
export class TransientAutoResumeEngine {
  private readonly deps: TransientAutoResumeDeps;
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  private readonly clearTimer: (handle: ReturnType<typeof setTimeout>) => void;
  private readonly userSendGuardMs: number;
  private readonly tailEventLimit: number;
  private readonly byAgent = new Map<string, AgentResumeState>();
  private readonly handledKeys = new Set<string>();
  private stopped = false;

  constructor(deps: TransientAutoResumeDeps) {
    this.deps = deps;
    this.now = deps.now ?? (() => Date.now());
    this.setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = deps.clearTimer ?? ((h) => clearTimeout(h));
    this.userSendGuardMs = deps.userSendGuardMs ?? DEFAULT_USER_SEND_GUARD_MS;
    this.tailEventLimit = deps.tailEventLimit ?? DEFAULT_TAIL_EVENT_LIMIT;
  }

  private getState(agentKey: string): AgentResumeState {
    let st = this.byAgent.get(agentKey);
    if (!st) {
      st = {
        streak: 0, lastHandledErrorId: null,
        lastUserSendAt: Number.NEGATIVE_INFINITY, lastResumeSentAt: Number.NEGATIVE_INFINITY,
        pending: null, probeInFlight: false, probeDirty: false, pendingEvalOnExit: false,
      };
      this.byAgent.set(agentKey, st);
    }
    return st;
  }

  private cancelPending(st: AgentResumeState): void {
    if (!st.pending) return;
    this.clearTimer(st.pending.handle);
    st.pending = null;
  }

  private cancelAllPending(): void {
    for (const st of this.byAgent.values()) { this.cancelPending(st); st.pendingEvalOnExit = false; }
  }

  private recordHandledKey(key: string): void {
    if (this.handledKeys.size >= MAX_HANDLED_DEDUP_KEYS) {
      const oldest = this.handledKeys.values().next().value;
      if (oldest !== undefined) this.handledKeys.delete(oldest);
    }
    this.handledKeys.add(key);
  }

  syncEnabled(enabled: boolean): void { if (!enabled) this.cancelAllPending(); }

  /** Records an explicit client/user send or terminal input to yield and avoid double-sends. */
  noteUserSend(agentKey: string, text?: string, atMs?: number): void {
    if (this.stopped) return;
    const st = this.getState(agentKey);
    const trimmed = (text ?? "").trim();
    if (st.pending && trimmed === AUTO_RESUME_PROMPT) {
      this.recordHandledKey(dedupKey(agentKey, st.pending.sessionKey, st.pending.errorId));
      st.lastHandledErrorId = st.pending.errorId;
    }
    this.cancelPending(st); st.pendingEvalOnExit = false;
    st.lastUserSendAt = Math.max(st.lastUserSendAt, atMs ?? this.now());
    if (trimmed && trimmed !== AUTO_RESUME_PROMPT) st.streak = 0;
  }

  /** Observes the latest published host agent inventory on each `publishNow()` cycle. */
  observeAgents(agents: readonly Agent[]): void {
    if (this.stopped) return;
    if (!this.deps.enabled()) { this.cancelAllPending(); return; }
    const liveKeys = new Set(agents.map((a) => a.key));
    for (const [key, st] of this.byAgent.entries()) {
      if (!liveKeys.has(key)) { this.cancelPending(st); this.byAgent.delete(key); }
    }
    for (const a of agents) {
      const st = this.getState(a.key);
      if (st.prevSessionKey !== undefined && st.prevSessionKey !== a.sessionKey) {
        this.cancelPending(st); st.streak = 0; st.lastHandledErrorId = null; st.pendingEvalOnExit = false;
      }
      const exitedWorking = st.prevStatus === "working";
      const enteredError = Boolean(a.errored) && (!st.prevErrored || st.prevStatusNote !== a.statusNote);
      st.prevSessionKey = a.sessionKey; st.prevStatus = a.status;
      st.prevErrored = Boolean(a.errored); st.prevStatusNote = a.statusNote;
      if (a.status === "working" || !isAgentEligibleForTransientResume(a)) { this.cancelPending(st); continue; }
      if (exitedWorking || enteredError || st.pendingEvalOnExit) {
        st.pendingEvalOnExit = false;
        this.scheduleProbe(a, st);
      }
    }
  }

  /** Observes live Uniflo session events for immediate detection without polling. */
  observeLiveEvent(agent: Agent, sessionKey: string, ev: ConvEvent): void {
    if (this.stopped) return;
    if (!this.deps.enabled()) { this.cancelAllPending(); return; }
    if (!agent.sessionKey || agent.sessionKey !== sessionKey) return;
    const st = this.getState(agent.key);

    if (ev.kind === "user_message" && !ev.synthetic) {
      this.cancelPending(st); st.pendingEvalOnExit = false;
      const trimmed = (ev.text ?? "").trim();
      if (trimmed && trimmed !== AUTO_RESUME_PROMPT) { st.streak = 0; st.lastUserSendAt = Math.max(st.lastUserSendAt, this.now()); }
      return;
    }
    if ((ev.kind === "tool_call" && isSwarmWaitToolName(ev.name)) ||
        (ev.kind === "tool_result" && !ev.is_error && (isSwarmWaitToolName(ev.name) || isSwarmWaitOutputText(ev.output)))) {
      this.cancelPending(st); st.pendingEvalOnExit = false; return;
    }
    if (ev.kind === "assistant_message" && !ev.partial && ev.text.trim()) {
      const trimmed = ev.text.trim();
      if (isPermanentErrorText(trimmed)) { this.cancelPending(st); st.pendingEvalOnExit = false; return; }
      if (trimmed.length > 320 || !isRecoverableTransientErrorText(trimmed)) {
        this.cancelPending(st); st.streak = 0; st.pendingEvalOnExit = false; return;
      }
    } else if (ev.kind === "system") {
      if (isNonErrorSystemEvent(ev)) return;
      const txt = `${ev.summary ?? ""} ${ev.text ?? ""}`.trim();
      if (isPermanentErrorText(txt)) { this.cancelPending(st); st.pendingEvalOnExit = false; return; }
      if (!isRecoverableTransientErrorText(txt)) return;
    } else if (ev.kind === "tool_result") {
      if (!ev.is_error) return;
      if (isPermanentErrorText(ev.output)) { this.cancelPending(st); st.pendingEvalOnExit = false; return; }
      if (!isRecoverableTransientErrorText(ev.output)) return;
    } else if (ev.kind !== "turn_end") {
      return;
    }

    if (agent.status === "working") { st.pendingEvalOnExit = true; return; }
    if (isAgentEligibleForTransientResume(agent)) this.scheduleProbe(agent, st);
  }

  private scheduleProbe(agent: Agent, st: AgentResumeState): void {
    if (st.probeInFlight) { st.probeDirty = true; return; }
    st.probeInFlight = true; st.probeDirty = false;
    const startedAt = this.now();
    void this.evaluateAgent(agent.key, startedAt).finally(() => {
      st.probeInFlight = false;
      if (st.probeDirty && !this.stopped && this.deps.enabled()) {
        st.probeDirty = false;
        const next = this.deps.getAgent(agent.key);
        if (next && isAgentEligibleForTransientResume(next)) this.scheduleProbe(next, st);
      }
    });
  }

  private isGuardedByUserSend(st: AgentResumeState, refMs: number): boolean {
    if (st.lastUserSendAt > refMs) return true;
    return st.lastUserSendAt > st.lastResumeSentAt && this.now() - st.lastUserSendAt < this.userSendGuardMs;
  }

  private async evaluateAgent(agentKey: string, probeStartedAt: number): Promise<void> {
    if (this.stopped || !this.deps.enabled()) return;
    const st = this.byAgent.get(agentKey);
    const live = this.deps.getAgent(agentKey);
    if (!st || !live || !isAgentEligibleForTransientResume(live)) { if (st) this.cancelPending(st); return; }
    if (this.deps.hasQueuedSend?.(agentKey) || this.isGuardedByUserSend(st, probeStartedAt)) { this.cancelPending(st); return; }

    const sessionKey = live.sessionKey ?? "";
    const events = sessionKey ? await this.deps.readSessionEvents(sessionKey, this.tailEventLimit).catch(() => []) : [];
    if (this.stopped || !this.deps.enabled()) return;
    const fresh = this.deps.getAgent(agentKey);
    if (!fresh || !isAgentEligibleForTransientResume(fresh) || (fresh.sessionKey ?? "") !== sessionKey) { this.cancelPending(st); return; }
    if (this.deps.hasQueuedSend?.(agentKey) || this.isGuardedByUserSend(st, probeStartedAt)) { this.cancelPending(st); return; }

    let candidate = detectAutoResumeCandidate(events, st.lastHandledErrorId);
    if (!candidate && !isTurnParkedInSwarmWait(events) && !isTurnEndedInPermanentError(events)) {
      const screenCand = buildScreenFallbackCandidate(fresh);
      if (screenCand && screenCand.errorId !== st.lastHandledErrorId) candidate = screenCand;
    }
    if (!candidate) {
      this.cancelPending(st);
      if (!fresh.errored && (fresh.status === "done" || fresh.status === "idle") && !detectAutoResumeCandidate(events, null)) st.streak = 0;
      return;
    }
    const dKey = dedupKey(agentKey, sessionKey, candidate.errorId);
    if (this.handledKeys.has(dKey) || st.lastHandledErrorId === candidate.errorId) return;
    if (st.pending?.sessionKey === sessionKey && st.pending.errorId === candidate.errorId) return;
    if (st.streak >= AUTO_RESUME_MAX_RETRIES) { this.cancelPending(st); return; }

    this.cancelPending(st);
    const attempt = st.streak + 1;
    const delayMs = computeAutoResumeDelayMs(st.streak);
    const scheduledAt = this.now();
    const handle = this.setTimer(() => { void this.firePending(agentKey, sessionKey, candidate, attempt, scheduledAt); }, delayMs);
    (handle as { unref?: () => void }).unref?.();
    st.pending = { handle, sessionKey, errorId: candidate.errorId, attempt, scheduledAt, summary: candidate.summary };
  }

  private async firePending(agentKey: string, sessionKey: string, candidate: AutoResumeCandidate, attempt: number, scheduledAt: number): Promise<void> {
    const st = this.byAgent.get(agentKey);
    if (!st?.pending || st.pending.errorId !== candidate.errorId || st.pending.sessionKey !== sessionKey) return;
    st.pending = null;
    if (this.stopped || !this.deps.enabled()) return;
    const live = this.deps.getAgent(agentKey);
    if (!live || (live.sessionKey ?? "") !== sessionKey || !isAgentEligibleForTransientResume(live)) return;
    if (this.deps.hasQueuedSend?.(agentKey) || st.lastUserSendAt >= scheduledAt || st.streak >= AUTO_RESUME_MAX_RETRIES) return;
    const dKey = dedupKey(agentKey, sessionKey, candidate.errorId);
    if (this.handledKeys.has(dKey) || st.lastHandledErrorId === candidate.errorId) return;

    this.recordHandledKey(dKey);
    st.lastHandledErrorId = candidate.errorId;
    st.streak = attempt;
    st.lastResumeSentAt = this.now();
    this.deps.log?.("info", "transient auto-resume triggered", { agent: agentKey, sessionKey, errorId: candidate.errorId, attempt, maxRetries: AUTO_RESUME_MAX_RETRIES, summary: candidate.summary });
    try { await this.deps.sendResumePrompt(live, AUTO_RESUME_PROMPT, candidate); }
    catch (err) { this.deps.log?.("warn", "transient auto-resume delivery failed", { agent: agentKey, errorId: candidate.errorId, error: err instanceof Error ? err.message : String(err) }); }
  }

  /** Returns active pending countdown metadata for diagnostics and deterministic tests. */
  getPending(agentKey: string): { errorId: string; sessionKey: string; attempt: number; summary: string } | null {
    const p = this.byAgent.get(agentKey)?.pending;
    return p ? { errorId: p.errorId, sessionKey: p.sessionKey, attempt: p.attempt, summary: p.summary } : null;
  }

  stop(): void { this.stopped = true; this.cancelAllPending(); this.byAgent.clear(); }
}
