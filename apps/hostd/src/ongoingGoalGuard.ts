import type { Agent, ConvEvent } from "@herdr-pocket/protocol";
import type { HcTerminal } from "./hcContract.ts";

export interface LiveTarget {
  agent: Agent;
  terminal: HcTerminal;
  activityRevision: number;
  busy: boolean;
  /** Optional active `/goal` / `/loop` / keep-alive state blocking premature idle reclamation. */
  ongoingGoal?: OngoingGoalState | null;
}

/** Hard upper bound on tracked ongoing-goal sessions so long-running host daemons never leak memory. */
export const MAX_TRACKED_ONGOING_GOAL_AGENTS = 512;

export type OngoingGoalMode = "goal" | "loop" | "keepalive";

export interface OngoingGoalState {
  active: boolean;
  mode: OngoingGoalMode;
  reason: string;
  startedAt: number;
  sessionKey?: string;
  sessionClearedAt?: number;
  createdAt?: number;
  programPid?: number;
}

export interface OngoingGoalIdentity {
  agentKey: string;
  sessionKey?: string;
  sessionClearedAt?: number;
  createdAt?: number;
  programPid?: number;
}

export function ongoingGoalIdentity(
  agent: { key: string; sessionKey?: string; sessionClearedAt?: number; programPid?: number },
  createdAt?: number,
): OngoingGoalIdentity {
  return {
    agentKey: agent.key,
    sessionKey: agent.sessionKey,
    sessionClearedAt: agent.sessionClearedAt,
    createdAt,
    programPid: agent.programPid,
  };
}

export interface ParsedGoalLoopCommand {
  action: "start" | "finish";
  mode: OngoingGoalMode | "any";
  summary?: string;
}

const GOAL_START_RE = /^\/goal(?:\s+([\s\S]+))?$/i;
const LOOP_START_RE = /^\/loop(?:\s+([\s\S]+))?$/i;
const GOAL_STOP_SUBCMD_RE = /^(?:cancel|stop|done|complete|completed|clear|end|off|abort|quit|exit)\b/i;
const SESSION_RESET_CMD_RE = /^\/(?:clear|reset|new|stop|cancel)\b/i;

const EXPLICIT_KEEPALIVE_TEXT_RE =
  /(?:\[(?:keep[-_ ]?alive|long[-_ ]?running|goal:active|loop:active)\]|<!--\s*keep[-_ ]?alive\s*-->)/i;
const EXPLICIT_KEEPALIVE_DONE_RE =
  /(?:\[(?:goal|loop):(?:done|completed|cancelled|canceled|stopped)\]|<!--\s*(?:goal|loop)[-_ ]?(?:done|stopped|cancelled)\s*-->)/i;

const ASSISTANT_COMPLETION_RE =
  /(?:^|[\n\s,，。；;:：!！])(?:goal\s+(?:completed|finished|cancelled|canceled|stopped|cleared)|loop\s+(?:stopped|cancelled|canceled|completed|ended)|目标已(?:完成|结束|取消|停止)|循环(?:任务)?已(?:停止|结束|取消|完成))(?:\s|[。.!！,，;；]|$)/i;

const STATUS_MSG_ACTIVE_RE =
  /(?:\b(?:running\s+)?\/(?:goal|loop)\b|\b(?:goal|loop)\s+(?:active|running|ongoing|watching)\b|\bkeep[-_ ]?alive\b|循环任务中|持续监控中|长任务运行中)/i;

const KEEPALIVE_LABEL_KEYS: ReadonlyArray<{ key: string; mode: OngoingGoalMode; label: string }> = [
  { key: "herdr.ongoing_goal", mode: "goal", label: "标签标记 /goal 进行中" },
  { key: "herdr.goal_active", mode: "goal", label: "标签标记 /goal 进行中" },
  { key: "ongoing_goal", mode: "goal", label: "标签标记 /goal 进行中" },
  { key: "goal_active", mode: "goal", label: "标签标记 /goal 进行中" },
  { key: "herdr.ongoing_loop", mode: "loop", label: "标签标记 /loop 进行中" },
  { key: "herdr.loop_active", mode: "loop", label: "标签标记 /loop 进行中" },
  { key: "ongoing_loop", mode: "loop", label: "标签标记 /loop 进行中" },
  { key: "loop_active", mode: "loop", label: "标签标记 /loop 进行中" },
  { key: "herdr.keep_alive", mode: "keepalive", label: "标签标记长任务保活" },
  { key: "keep_alive", mode: "keepalive", label: "标签标记长任务保活" },
  { key: "long_task", mode: "keepalive", label: "标签标记长任务保活" },
];

function isTruthyFlag(val: string | undefined): boolean {
  if (!val) return false;
  const lower = val.trim().toLowerCase();
  return lower === "1" || lower === "true" || lower === "yes" || lower === "on" || lower === "active";
}

function summarizeGoalArg(raw: string | undefined): string | undefined {
  const cleaned = (raw ?? "").replace(/\s+/g, " ").trim();
  if (!cleaned) return undefined;
  return cleaned.length > 72 ? `${cleaned.slice(0, 71)}\u2026` : cleaned;
}

/**
 * Parses a user-entered command or prompt for `/goal`, `/loop`, explicit keep-alive
 * activation, or explicit termination/cancellation commands.
 */
export function parseGoalLoopCommand(rawText: string): ParsedGoalLoopCommand | null {
  const text = (rawText || "").trim();
  if (!text) return null;

  const firstLine = text.split(/\r?\n/, 1)[0]!.trim();

  if (SESSION_RESET_CMD_RE.test(firstLine)) {
    return { action: "finish", mode: "any", summary: firstLine };
  }

  const goalMatch = GOAL_START_RE.exec(firstLine);
  if (goalMatch) {
    const arg = (goalMatch[1] ?? "").trim();
    if (GOAL_STOP_SUBCMD_RE.test(arg)) {
      return { action: "finish", mode: "goal", summary: arg };
    }
    return { action: "start", mode: "goal", summary: summarizeGoalArg(arg) };
  }

  const loopMatch = LOOP_START_RE.exec(firstLine);
  if (loopMatch) {
    const arg = (loopMatch[1] ?? "").trim();
    if (GOAL_STOP_SUBCMD_RE.test(arg)) {
      return { action: "finish", mode: "loop", summary: arg };
    }
    return { action: "start", mode: "loop", summary: summarizeGoalArg(arg) };
  }

  if (EXPLICIT_KEEPALIVE_DONE_RE.test(text)) {
    return { action: "finish", mode: "any" };
  }

  if (EXPLICIT_KEEPALIVE_TEXT_RE.test(text)) {
    return { action: "start", mode: "keepalive", summary: "显式长任务保活标记" };
  }

  return null;
}

/**
 * Returns true when an assistant message unambiguously signals that an active
 * `/goal` or `/loop` long-running task has completed or been cancelled.
 */
export function isAssistantGoalCompletionSignal(rawText: string): boolean {
  const text = (rawText || "").trim();
  if (!text) return false;
  return EXPLICIT_KEEPALIVE_DONE_RE.test(text) || ASSISTANT_COMPLETION_RE.test(text);
}

/**
 * Scans chronological `ConvEvent[]` to determine whether an unfinished `/goal`,
 * `/loop`, or explicit keep-alive task is currently active in the session.
 */
export function inspectOngoingGoalFromEvents(events: readonly ConvEvent[]): OngoingGoalState | null {
  let state: OngoingGoalState | null = null;

  for (const ev of events) {
    if (ev.kind === "user_message") {
      const cmd = parseGoalLoopCommand(ev.text);
      if (!cmd) continue;
      if (cmd.action === "start") {
        const mode: OngoingGoalMode = cmd.mode === "any" ? "keepalive" : cmd.mode;
        state = {
          active: true,
          mode,
          reason: cmd.summary ? `/${mode}: ${cmd.summary}` : `正在运行 /${mode} 长任务`,
          startedAt: ev.ts || 0,
          sessionKey: ev.session,
        };
      } else if (cmd.action === "finish") {
        if (state && (cmd.mode === "any" || state.mode === cmd.mode)) {
          state = null;
        }
      }
      continue;
    }

    if (ev.kind === "assistant_message" && state?.active) {
      if (isAssistantGoalCompletionSignal(ev.text)) {
        state = null;
      }
      continue;
    }

    if (ev.kind === "system" && state?.active) {
      const sysText = `${ev.summary ?? ""} ${ev.text ?? ""}`;
      if (ev.subtype === "session_cleared" || ev.subtype === "reset" || EXPLICIT_KEEPALIVE_DONE_RE.test(sysText)) {
        state = null;
      }
    }
  }

  return state;
}

/**
 * Inspects live terminal labels, status message, and explicit target metadata
 * for active `/goal`, `/loop`, or keep-alive long-task signals.
 */
export function inspectOngoingGoalFromTarget(
  target: Pick<LiveTarget, "agent" | "terminal" | "ongoingGoal">,
): OngoingGoalState | null {
  if (target.ongoingGoal?.active) {
    return target.ongoingGoal;
  }

  const labels = target.terminal.labels;
  if (labels) {
    for (const spec of KEEPALIVE_LABEL_KEYS) {
      if (isTruthyFlag(labels[spec.key])) {
        return {
          active: true,
          mode: spec.mode,
          reason: spec.label,
          startedAt: target.terminal.created_ms ?? 0,
          sessionKey: target.agent.sessionKey,
          sessionClearedAt: target.agent.sessionClearedAt ?? 0,
          createdAt: target.terminal.created_ms,
          programPid: target.agent.programPid,
        };
      }
    }
  }

  const statusMsg = target.terminal.status?.msg ?? "";
  if (statusMsg && STATUS_MSG_ACTIVE_RE.test(statusMsg)) {
    const mode: OngoingGoalMode = /\/loop\b|\bloop\b|循环/i.test(statusMsg)
      ? "loop"
      : /\/goal\b|\bgoal\b|目标/i.test(statusMsg)
        ? "goal"
        : "keepalive";
    return {
      active: true,
      mode,
      reason: `终端状态提示长任务活跃（${statusMsg.trim().slice(0, 60)}）`,
      startedAt: target.terminal.status_ms ?? target.terminal.created_ms ?? 0,
      sessionKey: target.agent.sessionKey,
      sessionClearedAt: target.agent.sessionClearedAt ?? 0,
      createdAt: target.terminal.created_ms,
      programPid: target.agent.programPid,
    };
  }

  return null;
}

function sameIncarnation(stored: OngoingGoalState, identity: OngoingGoalIdentity): boolean {
  if (stored.sessionKey && identity.sessionKey && stored.sessionKey !== identity.sessionKey) {
    return false;
  }
  const storedClear = stored.sessionClearedAt ?? 0;
  const curClear = identity.sessionClearedAt ?? 0;
  if (curClear !== storedClear) {
    return false;
  }
  if (stored.createdAt && identity.createdAt && stored.createdAt !== identity.createdAt) {
    return false;
  }
  if (stored.programPid && identity.programPid && stored.programPid !== identity.programPid) {
    return false;
  }
  return true;
}

/**
 * Bounded per-host registry tracking active `/goal`, `/loop`, and explicit
 * keep-alive tasks across live agents. Automatically invalidates entries when
 * a session clears, restarts, or swaps incarnation so normal idle reclamation
 * resumes without stale locks.
 */
export class OngoingGoalGuardRegistry {
  private readonly entries = new Map<string, OngoingGoalState>();
  private readonly maxEntries: number;

  constructor(maxEntries = MAX_TRACKED_ONGOING_GOAL_AGENTS) {
    this.maxEntries = Math.max(1, Math.floor(maxEntries));
  }

  get size(): number {
    return this.entries.size;
  }

  private put(agentKey: string, state: OngoingGoalState): void {
    this.entries.delete(agentKey);
    while (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
    this.entries.set(agentKey, state);
  }

  observeUserCommand(identity: OngoingGoalIdentity, text: string, nowMs = Date.now()): OngoingGoalState | null {
    const cmd = parseGoalLoopCommand(text);
    if (!cmd) return this.getActive(identity);
    if (cmd.action === "start") {
      const mode: OngoingGoalMode = cmd.mode === "any" ? "keepalive" : cmd.mode;
      const next: OngoingGoalState = {
        active: true,
        mode,
        reason: cmd.summary ? `/${mode}: ${cmd.summary}` : `正在运行 /${mode} 长任务`,
        startedAt: nowMs,
        sessionKey: identity.sessionKey,
        sessionClearedAt: identity.sessionClearedAt ?? 0,
        createdAt: identity.createdAt,
        programPid: identity.programPid,
      };
      this.put(identity.agentKey, next);
      return next;
    }

    const existing = this.entries.get(identity.agentKey);
    if (existing && (cmd.mode === "any" || existing.mode === cmd.mode)) {
      this.entries.delete(identity.agentKey);
    }
    return null;
  }

  observeAssistantText(identity: OngoingGoalIdentity, text: string): boolean {
    const existing = this.entries.get(identity.agentKey);
    if (!existing || !sameIncarnation(existing, identity)) {
      if (existing) this.entries.delete(identity.agentKey);
      return false;
    }
    if (isAssistantGoalCompletionSignal(text)) {
      this.entries.delete(identity.agentKey);
      return true;
    }
    return false;
  }

  /**
   * Processes live session transcript events so locally entered `/goal` or `/loop`
   * commands are tracked and finalized assistant completion or session-clear
   * events release idle-close protection automatically.
   */
  observeSessionEvent(identity: OngoingGoalIdentity, ev: ConvEvent): void {
    if (ev.kind === "user_message") {
      if (!ev.synthetic && ev.text?.trim()) {
        this.observeUserCommand(identity, ev.text, ev.ts || Date.now());
      }
      return;
    }
    if (ev.kind === "assistant_message") {
      if (!ev.partial && ev.text?.trim()) {
        this.observeAssistantText(identity, ev.text);
      }
      return;
    }
    if (ev.kind === "system" && (ev.subtype === "session_cleared" || ev.subtype === "reset")) {
      this.forget(identity.agentKey);
    }
  }

  markActive(identity: OngoingGoalIdentity, mode: OngoingGoalMode, reason: string, nowMs = Date.now()): OngoingGoalState {
    const next: OngoingGoalState = {
      active: true,
      mode,
      reason: reason.trim() || `正在运行 /${mode} 长任务`,
      startedAt: nowMs,
      sessionKey: identity.sessionKey,
      sessionClearedAt: identity.sessionClearedAt ?? 0,
      createdAt: identity.createdAt,
      programPid: identity.programPid,
    };
    this.put(identity.agentKey, next);
    return next;
  }

  markCompleted(agentKey: string): void {
    this.entries.delete(agentKey);
  }

  markCancelled(agentKey: string): void {
    this.entries.delete(agentKey);
  }

  forget(agentKey: string): void {
    this.entries.delete(agentKey);
  }

  getActive(identity: OngoingGoalIdentity): OngoingGoalState | null {
    const existing = this.entries.get(identity.agentKey);
    if (!existing || !existing.active) return null;
    if (!sameIncarnation(existing, identity)) {
      this.entries.delete(identity.agentKey);
      return null;
    }
    return existing;
  }
}
