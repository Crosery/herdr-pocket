import type { TerminalChoiceOption } from "./askQuestion.ts";

/** Published by the host for a single verified in-place process handoff.
 * Not a write credential: commands still pin the current foreground PID. */
export type ModelSwitchHandoff =
  | { phase: "resuming" }
  | { phase: "resumed"; fromPid: number; toPid: number; sessionKey: string; sessionClearedAt?: number };

// ---------------------------------------------------------------------------
// Agents (unified view over herdr-core terminals and herdr TUI agents)
// ---------------------------------------------------------------------------

/** Where the agent lives on its host. */
export type AgentSource = "hc" | "herdr" | "uniflo";

/**
 * Unified status. Superset of herdr (`idle|working|blocked|done|unknown`) and
 * herdr-core status; Uniflo `work` maps to `working`.
 */
export type AgentStatus = "working" | "blocked" | "done" | "idle" | "unknown";

export interface AgentListeningPort {
  port: number;
  pid: number;
  processName: string;
  host: string;
  protocol: "http" | "tcp";
  title?: string;
  url?: string;
  /** Optional attribution hint; omitted for direct process-tree/env/tty matches and `"cwd"` for detached project-CWD fallbacks. */
  source?: "cwd";
}

export type TutorialStatus = 0 | 1 | 2;

/** Host-detected active interactive prompt (Ask menu, approval dialog, or auth gate) across all harnesses. */
export interface AgentInteraction {
  kind: "question" | "permission" | "auth";
  prompt?: string;
  choices?: TerminalChoiceOption[];
  multiSelect?: boolean;
  source: "structured_tool" | "terminal";
}

export interface PeerAgentRef { agent: string; programPid?: number; sessionKey?: string; sessionClearedAt?: number }
export interface AgentProcessInfo {
  pid: number; ppid: number; name: string; command: string;
  elapsedSec?: number; cpuPct?: number; rssKb?: number; state?: string; ports?: number[];
}
export interface AgentProcessStdioTarget {
  fd: "stdout" | "stderr";
  target: string;
}
export interface AgentProcessDetail {
  pid: number;
  ppid: number;
  name: string;
  /** Redacted full command line (bounded length). */
  command: string;
  cwd?: string;
  state?: string;
  elapsedSec?: number;
  startedAt?: string;
  cpuPct?: number;
  rssKb?: number;
  alive: boolean;
  ports?: number[];
  children?: AgentProcessInfo[];
  /** Redacted stdout/stderr tail or matched command execution output. */
  output?: string;
  /** Human-readable label of where `output` was read from (e.g. log file, command result, terminal tail). */
  outputSource?: string;
  /** Whether `output` was truncated to fit the wire byte budget. */
  outputTruncated?: boolean;
  stdioTargets?: AgentProcessStdioTarget[];
  capturedAt: number;
}
export interface AgentTodoItem {
  id: string; content: string; status: "pending" | "in_progress" | "completed" | "cancelled";
  priority?: string; activeForm?: string;
}
export interface AgentTodoList {
  items: AgentTodoItem[]; source: string; harness: string; updatedAt: number;
  summary: { total: number; completed: number; inProgress: number; pending: number };
}
export interface AgentRuntimeInfo { processes: AgentProcessInfo[]; todoList?: AgentTodoList }
export interface Agent {
  /** Changes when the runtime projection changes. Under snapshot pressure fetch agent.runtime. */
  runtimeRevision?: number;
  runtime?: AgentRuntimeInfo;
  /** Globally unique: `<deviceId>/<source>:<localId>`. */
  key: string;
  deviceId: string;
  source: AgentSource;
  /** Address on the host: hc `t42`, herdr terminal id, ... */
  localId: string;
  /** Harness / program, e.g. claude-code, omp, codex, sh. */
  harness: string;
  /**
   * Human title: the name given in herdr when there is one, else the Uniflo
   * session title, else the terminal title.
   */
  title?: string;
  /** Name given to the terminal in herdr (e.g. `hc run --name`); also used as `title`. */
  name?: string;
  /** "space / tab" location in the herdr GUI, with the names the desktop app shows. */
  where?: string;
  /** Authoritative stable space id on the host (never guessed from `where`); optional for older hosts. */ spaceId?: string;
  /** Authoritative space display name on the host (never guessed from `where`); optional for older hosts. */ spaceName?: string;
  /** Authoritative stable tab id on the host (never guessed from `where`); optional for older hosts. */ tabId?: string;
  /** Authoritative terminal creation timestamp (ms) from hostd (`hc.created_ms`); immutable per terminal generation. */ terminalCreatedMs?: number;
  /** Authoritative terminal root process PID from hostd (`hc.pid`); immutable per terminal process generation. */ terminalPid?: number;
  cwd?: string;
  status: AgentStatus;
  /** Underlying terminal is still in finished `done` state even after `herdr.seen` lowers `status` to `"idle"`. */ lastTurnDone?: boolean;
  statusKind?: "permission" | "question" | "auth";
  statusSince?: number;
  /**
   * What the program says about a `blocked` state, when it says something,
   * e.g. its error message. Older hosts never send it.
   */
  statusNote?: string;
  /** Active non-input terminal subscreen hint detected by hostd. */
  subscreen?: "viewer" | "pager" | null;
  /** Host-normalized active interaction (Ask question menu, approval, or auth prompt) across all harnesses. */
  interaction?: AgentInteraction;
  /**
   * The program stopped on an error (a model or connection failure) rather than
   * on a question. `status` is `blocked` then, so older apps still flag it.
   */
  errored?: boolean;
  errorKind?: "quota" | "rate_limit" | "credits" | "network" | "auth" | "provider" | "error";
  subagentsFailed?: number;
  warningNote?: string;
  turn?: number;
  /** True for plain shells; the app hides them by default. */
  isShell: boolean;
  /** A saved conversation on this terminal, readable before its program starts. */
  dormant?: boolean;
  dormantReason?: "reboot" | "exited" | "sleeping";
  /**
   * True when hostd quietly auto-restored a previously non-working session in the background.
   * Clients and the assistant suppress "needs attention" / "completed" popups until the user interacts with it.
   */
  restoredQuiet?: boolean;
  /**
   * True when an agent tab fell back to a bare shell (e.g. crashed/killed while Herdr metadata
   * still keeps `harness` and `isShell: false` for tab placement). `agentProgram()` reports `"shell"`.
   */
  exitedToShell?: boolean;
  /** Matching Uniflo session key, when found (enables the chat view). */
  sessionKey?: string;
  /** Epoch ms when the agent's active session was last cleared/reset via slash command (e.g. `/clear`, `/new`). */
  sessionClearedAt?: number;
  /**
   * Process id of the agent program in the terminal's foreground, when the host knows it (agents
   * that report their state; not plain shells). A new id means the terminal runs another program:
   * apps then show that program's conversation, never the previous one's (`isOtherProgram`).
   */
  programPid?: number;
  modelHandoff?: ModelSwitchHandoff;
  model?: string;
  /** Current thinking/reasoning effort inferred from the matched session, when known. */
  thinkingLevel?: string;
  /** First human prompt of the matched session. */
  preview?: string;
  costUsd?: number;
  contextTokens?: number;
  contextLimit?: number;
  /** Prompt cache hit ratio (`0`–`100`, 1 decimal place) computed from observed session usage. */
  cacheHitPct?: number;
  /** Subagent sessions spawned by the matched session (Uniflo `parent`). */
  subagents?: number; subagentsWorking?: number; swarmWorkers?: number; swarmWorkersWorking?: number;
  /**
   * Messages typed into it while it was busy that its program has not taken
   * yet (Claude Code and the like hold them in the input box until the turn
   * ends). Absent or 0 when nothing is waiting.
   */
  queued?: number;
  /** Individual message texts waiting in the terminal program's input queue (FIFO). */
  queuedItems?: string[];
  /** The oldest waiting message, clipped. */
  queuedText?: string;
  /** When the oldest waiting message was typed in (epoch ms). */
  queuedSince?: number;
  /** Listening TCP ports started inside this agent's terminal process tree (local service discovery). */
  listeningPorts?: AgentListeningPort[];
  updatedAt: number;
}

/** A pane can be reused by another Codex process or another thread on the same process. */
export type ModelSwitchTarget = Pick<Agent, "sessionKey" | "programPid" | "sessionClearedAt" | "model">;
export interface PendingSwitchState {
  target?: ModelSwitchTarget;
  applying?: boolean;
  failure?: string;
}
