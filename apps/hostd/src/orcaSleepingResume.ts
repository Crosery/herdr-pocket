import { win32 } from "node:path";

// Bound cold starts separately from active sessions. A stuck launcher must not hold a pane forever.
const DEFAULT_WAKE_TIMEOUT_MS = 30_000;
const DEFAULT_CONCURRENT_STARTS = 4;
const MAX_ARGV_LENGTH = 32;
const MAX_ARGUMENT_CHARS = 32_768;

export interface SleepingSessionRef {
  projectId: string;
  /** Stable pane / chat identity in this project, independent of the provider's thread ID. */
  id: string;
}

export interface SleepingMessage {
  role: "user" | "assistant" | "system" | "tool";
  text: string;
}

export interface SleepingSession extends SleepingSessionRef {
  harness: string;
  sessionId: string;
  cwd: string;
  providerCwd?: string;
  transport?: "cli" | "acp";
  /** Host-recorded argv only. Never accept a command line from the viewer. */
  resumeArgv?: readonly string[];
  ompResumeFilePath?: string;
  model?: string;
  effort?: string;
  mode?: string;
  title?: string;
  history?: readonly SleepingMessage[];
  /** Large histories may instead be loaded lazily from the host transcript store. */
  historyRef?: string;
  state?: "sleeping" | "exited" | "failed" | "waking" | "running";
}

type SessionRow = Omit<SleepingSession, "history"> & { state: NonNullable<SleepingSession["state"]> };

type ResumeTarget = SleepingSessionRef & { harness: string; sessionId: string; cwd: string };
export type OrcaResumeRecipe = ResumeTarget & (
  | { kind: "cli"; command: string; args: string[] }
  | { kind: "acp"; method: "session/load"; sessionKey: string; model?: string; effort?: string; mode?: string }
);

const RESUME_FLAGS = new Map<string, readonly string[]>([
  ["claude", ["--resume", "-r"]], ["codex", ["resume"]], ["omp", ["-r", "--resume"]],
  ["opencode", ["-s", "--session"]], ["gemini", ["--resume", "-r"]], ["cursor", ["--resume"]],
]);

function valid(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_ARGUMENT_CHARS &&
    value.trim() === value && !/[\x00-\x1f\x7f]/.test(value);
}

function absolute(path: string): boolean {
  return valid(path) && (/^\//.test(path) || /^[a-z]:[\\/]/i.test(path) || /^\\\\[^\\]+\\[^\\]+/.test(path));
}

// Consume complete option/value pairs. A prompt, second target or permission bypass invalidates
// the whole recipe. Never salvage a different command by deleting unrecognized arguments.
function matchesResume(argv: readonly string[], harness: string, flags: readonly string[], target: string): boolean {
  if (!Array.isArray(argv) || !argv.length || argv.length > MAX_ARGV_LENGTH || !argv.every(valid)) return false;
  const [command, ...args] = argv;
  if (!command || (command !== win32.basename(command) && !absolute(command))) return false;
  const binary = win32.basename(command).replace(/\.exe$/i, "").toLowerCase();
  if (binary !== harness && !(harness === "cursor" && binary === "cursor-agent")) return false;
  let resumed = false;
  for (let i = 0; i < args.length;) {
    const token = args[i++]!;
    const eq = token.startsWith("--") ? token.indexOf("=") : -1;
    const key = eq < 0 ? token : token.slice(0, eq);
    const value = eq < 0 ? args[i++] : token.slice(eq + 1);
    if (!valid(value) || value.startsWith("-")) return false;
    if (flags.includes(key)) {
      if (resumed || value !== target) return false;
      resumed = true;
    } else if (key === "--permission-mode" && harness === "claude") {
      if (value !== "default" && value !== "plan") return false;
    } else if (!["--model", "-m", "--effort", "--profile", "--agent", "--variant", "--thinking"].includes(key)) {
      return false;
    }
  }
  return resumed;
}

/** The caller launches argv without a shell or hands the ACP target to resumeSession(). */
export function buildOrcaResumeRecipe(session: SleepingSession): OrcaResumeRecipe | null {
  const { projectId, id, harness, sessionId, transport = "cli", resumeArgv, ompResumeFilePath } = session;
  const cwd = session.providerCwd ?? session.cwd;
  if (![projectId, id, harness, sessionId].every(valid) || !absolute(cwd)) return null;
  const target = { projectId, id, harness, sessionId, cwd };
  if (transport === "acp") {
    if (resumeArgv !== undefined || ompResumeFilePath !== undefined) return null;
    const { model, effort, mode } = session;
    return { ...target, kind: "acp", method: "session/load", sessionKey: JSON.stringify([projectId, id]), model, effort, mode };
  }
  const flags = RESUME_FLAGS.get(harness);
  if (transport !== "cli" || !flags || sessionId.startsWith("-") || sessionId === "latest") return null;
  if (ompResumeFilePath !== undefined && (harness !== "omp" || !absolute(ompResumeFilePath))) return null;
  const thread = ompResumeFilePath ?? sessionId;
  const argv = resumeArgv === undefined ? [harness === "cursor" ? "cursor-agent" : harness, flags[0]!, thread] : resumeArgv;
  if (!matchesResume(argv, harness, flags, thread)) return null;
  return { ...target, kind: "cli", command: argv[0]!, args: argv.slice(1) };
}

export type ResumeIntent = "history" | "click" | "send";
export type ResumePlan =
  | { action: "history" | "reuse" | "join" }
  | { action: "resume"; recipe: OrcaResumeRecipe }
  | { action: "unavailable"; hint: string };

const hints = {
  unavailable: "缺少有效的原会话恢复信息，仍可查看历史记录。",
  busy: "正在启动的会话较多，请稍后重试。",
  launch_failed: "未能恢复原会话，请检查本机工具与工作目录后重试。",
  timeout: "恢复原会话超时，可重试或先查看历史记录。",
  superseded: "会话状态已变化，请重新打开。",
};

export function planClickToResume(session: SleepingSession, intent: ResumeIntent = "click"): ResumePlan {
  if (intent === "history") return { action: "history" };
  if (session.state === "running") return { action: "reuse" };
  if (session.state === "waking") return { action: "join" };
  const recipe = buildOrcaResumeRecipe(session);
  return recipe ? { action: "resume", recipe } : { action: "unavailable", hint: hints.unavailable };
}

export type WakeResult<H> = { ok: true; handle: H; reused: boolean } | { ok: false; reason: keyof typeof hints; hint: string };
export interface SleepingSessionDeps<H> {
  /** Resolve only when attached to the original session. Abort must stop an outstanding launch. */
  wake: (recipe: OrcaResumeRecipe, signal: AbortSignal) => Promise<H>;
  /** Reap an orphan if the launcher races cancellation. Live handles belong to the host. */
  release?: (handle: H) => void | Promise<void>;
  wakeTimeoutMs?: number;
  maxConcurrent?: number;
}

interface Entry<H> {
  row: SessionRow;
  history?: SleepingMessage[];
  handle?: H;
  flight?: { result: Promise<WakeResult<H>>; cancel: () => void; adopt: (handle: H) => void };
}

function failure(reason: keyof typeof hints) {
  return { ok: false as const, reason, hint: hints[reason] };
}

/** Durable rows and history are independent of process lifetime. Only an explicit wake starts work. */
export class SleepingSessionRegistry<H = string> {
  private readonly groups = new Map<string, Map<string, Entry<H>>>();
  private readonly deps: SleepingSessionDeps<H>;
  private active = 0;
  private disposed = false;

  constructor(deps: SleepingSessionDeps<H>, snapshot: readonly SleepingSession[] = []) {
    this.deps = deps;
    for (const session of snapshot) this.upsert(session);
  }

  private entry({ projectId, id }: SleepingSessionRef) { return this.groups.get(projectId)?.get(id); }

  /** A transcript refresh is not a lifecycle event. Only a different target replaces a live pane. */
  upsert(session: SleepingSession): void {
    if (this.disposed || !valid(session.projectId) || !valid(session.id)) throw new Error("Invalid sleeping session");
    const { history, state, ...data } = structuredClone(session);
    const group = this.groups.get(session.projectId) ?? new Map<string, Entry<H>>();
    const old = group.get(session.id);
    if (old && old.row.sessionId === data.sessionId && old.row.harness === data.harness &&
        (old.row.transport ?? "cli") === (data.transport ?? "cli") &&
        (old.row.providerCwd ?? old.row.cwd) === (data.providerCwd ?? data.cwd)) {
      const current = old.row.state;
      old.row = { ...data, state: current === "running" || current === "waking" ? current : state === "exited" ? state : current };
      if (history) old.history = history.slice();
      return;
    }
    this.groups.set(session.projectId, group);
    group.set(session.id, {
      row: { ...data, state: state === "exited" || state === "failed" ? state : "sleeping" },
      history: history?.slice(),
    });
    old?.flight?.cancel();
  }

  get(ref: SleepingSessionRef): SessionRow | undefined { return structuredClone(this.entry(ref)?.row); }
  history(ref: SleepingSessionRef): SleepingMessage[] | undefined { return structuredClone(this.entry(ref)?.history); }
  projects(): string[] { return [...this.groups.keys()]; }

  list(projectId?: string): SessionRow[] {
    const groups = projectId === undefined ? this.groups.values() : [this.groups.get(projectId)];
    const rows: SessionRow[] = [];
    for (const group of groups) if (group) for (const { row } of group.values()) rows.push(structuredClone(row));
    return rows;
  }

  snapshot(): SleepingSession[] {
    return this.list().map((row) => ({
      ...row, history: this.history(row), state: row.state === "running" || row.state === "waking" ? "sleeping" : row.state,
    }));
  }

  plan(ref: SleepingSessionRef, intent: ResumeIntent = "click"): ResumePlan {
    const entry = this.entry(ref);
    return entry ? planClickToResume(entry.row, intent) : { action: "unavailable", hint: hints.unavailable };
  }

  markRunning(ref: SleepingSessionRef, handle: H): boolean {
    const entry = this.entry(ref);
    if (!entry || this.disposed) return false;
    if (entry.flight) entry.flight.adopt(handle);
    else {
      entry.handle = handle;
      entry.row.state = "running";
    }
    return true;
  }

  private park(ref: SleepingSessionRef, state: "exited" | "sleeping", expected?: H): boolean {
    const entry = this.entry(ref);
    if (!entry || (expected !== undefined && entry.handle !== expected)) return false;
    delete entry.handle;
    entry.row.state = state;
    entry.flight?.cancel();
    return true;
  }

  markExited(ref: SleepingSessionRef, expected?: H): boolean { return this.park(ref, "exited", expected); }
  markSleeping(ref: SleepingSessionRef, expected?: H): boolean { return this.park(ref, "sleeping", expected); }

  remove(ref: SleepingSessionRef): boolean {
    const group = this.groups.get(ref.projectId);
    const entry = group?.get(ref.id);
    if (!group || !entry) return false;
    group.delete(ref.id);
    if (!group.size) this.groups.delete(ref.projectId);
    entry.flight?.cancel();
    return true;
  }

  /** Coalesce only the launch. Each sender delivers its own message after the shared handle is ready. */
  wake(ref: SleepingSessionRef, intent: "click" | "send" = "click"): Promise<WakeResult<H>> {
    const entry = this.entry(ref);
    if (this.disposed || !entry) return Promise.resolve(failure("unavailable"));
    if (entry.flight) return entry.flight.result;
    if (entry.row.state === "running") return Promise.resolve({ ok: true, handle: entry.handle!, reused: true });
    const plan = planClickToResume(entry.row, intent);
    if (plan.action !== "resume") return Promise.resolve(failure("unavailable"));
    if (this.active >= (this.deps.maxConcurrent ?? DEFAULT_CONCURRENT_STARTS)) return Promise.resolve(failure("busy"));

    this.active++;
    entry.row.state = "waking";
    const controller = new AbortController();
    let resolve!: (value: WakeResult<H>) => void;
    const result = new Promise<WakeResult<H>>((done) => { resolve = done; });
    const finish = (outcome: WakeResult<H>) => {
      if (entry.flight?.result !== result) {
        if (outcome.ok && this.entry(entry.row)?.handle !== outcome.handle) {
          void Promise.resolve().then(() => this.deps.release?.(outcome.handle)).catch(() => {});
        }
        return;
      }
      clearTimeout(timer);
      delete entry.flight;
      this.active--;
      if (outcome.ok) {
        entry.row.state = "running";
        entry.handle = outcome.handle;
      } else {
        if (outcome.reason !== "superseded") entry.row.state = "failed";
        controller.abort();
      }
      resolve(outcome);
    };
    const timer = setTimeout(() => finish(failure("timeout")), this.deps.wakeTimeoutMs ?? DEFAULT_WAKE_TIMEOUT_MS);
    entry.flight = {
      result,
      cancel: () => finish(failure("superseded")),
      adopt: (handle) => {
        finish({ ok: true, handle, reused: true });
        controller.abort();
      },
    };
    void Promise.resolve().then(() => {
      controller.signal.throwIfAborted();
      return this.deps.wake(plan.recipe, controller.signal);
    }).then((handle) => finish({ ok: true, handle, reused: false }), () => finish(failure("launch_failed")));
    return result;
  }

  dispose(): void {
    this.disposed = true;
    for (const group of this.groups.values()) for (const entry of group.values()) entry.flight?.cancel();
    this.groups.clear();
  }
}
