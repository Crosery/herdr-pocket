import { agentKey, isKnownAgentHarness, type Agent, type AgentStatus, type GuardedIdleCloseRequest, type GuardedIdleCloseResult } from "@herdr-pocket/protocol";
import type { HcTerminal } from "./hc.ts";
import { inspectOngoingGoalFromTarget, type OngoingGoalState } from "./ongoingGoalGuard.ts";
import { RpcFailure } from "./sessionRpc.ts";

/** Only the terminal owner can atomically compare this evidence and end that exact incarnation.
 * A read followed by an unconditional terminate is NOT an implementation of this interface. */
export interface AtomicIdleSnapshot {
  localId: string;
  /** Opaque incarnation + activity revision; even an idle -> busy -> idle cycle invalidates it. */
  revision: string;
  createdAt: number;
  programPid: number;
  sessionKey: string;
  clearBoundaryTs: number;
  status: AgentStatus;
  activeChildren: number;
  queuedInputs: number;
  interaction: boolean;
}

export interface GuardedTerminalBackend {
  readonly kind: "atomic_idle_v1";
  inspect(localId: string, signal: AbortSignal): Promise<AtomicIdleSnapshot | null>;
  /** Must revalidate the host gate at commit, atomically check revision, identity, idle,
   * children and input, and deduplicate operations by (actor, operationId). */
  compareAndClose(command: {
    actor: string;
    operationId: string;
    signal: AbortSignal;
    expected: Readonly<AtomicIdleSnapshot>;
    authorized: () => boolean;
  }): Promise<GuardedIdleCloseResult["outcome"]>;
}

export interface LiveTarget {
  agent: Agent;
  terminal: HcTerminal;
  activityRevision: number;
  busy: boolean;
  /** Optional active `/goal` / `/loop` / keep-alive state blocking premature idle reclamation. */
  ongoingGoal?: OngoingGoalState | null;
}
interface Control {
  backend(): GuardedTerminalBackend | undefined;
  authorize(from: string): void;
  live(key: string): LiveTarget | undefined;
  closed(key: string, evidence: Readonly<AtomicIdleSnapshot>): void;
}

// Bound request amplification/leaked history to one small recent gesture ledger per host.
// This is an in-flight coalescer, not a substitute for the atomic owner's idempotency receipts.
const MAX_GESTURES = 256;
// Spend at most one standard terminal-owner RPC deadline on the entire interactive operation.
export const GUARDED_IDLE_TIMEOUT_MS = 10_000;
const MAX_OPERATION_ID = 128; // UUID or an equivalent opaque viewer token.
const MAX_REFERENCE = 1024; // IDs only, not prompts or arbitrary terminal input.
const FIELDS = new Set(["agent", "operationId", "expectedStatus", "expectedSessionKey", "expectedClearBoundaryTs"]);
const isRef = (s: unknown): s is string => typeof s === "string" && s.length > 0 && s.length <= MAX_REFERENCE &&
  s === s.trim() && !/[\x00-\x1f\x7f]/.test(s);
const validInt = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;

function request(p: GuardedIdleCloseRequest): Readonly<GuardedIdleCloseRequest> {
  if (!p || typeof p !== "object" || Array.isArray(p) || Object.keys(p).some(k => !FIELDS.has(k)) ||
      !isRef(p.agent) || !isRef(p.operationId) || p.operationId.length > MAX_OPERATION_ID ||
      !/^[A-Za-z0-9:._-]+$/.test(p.operationId) || (p.expectedStatus !== "idle" && p.expectedStatus !== "done") ||
      (p.expectedSessionKey !== undefined && !isRef(p.expectedSessionKey)) ||
      (p.expectedClearBoundaryTs !== undefined && !validInt(p.expectedClearBoundaryTs))) {
    throw new RpcFailure("bad_request", "请使用当前会话的关闭请求");
  }
  return Object.freeze({ ...p });
}

type Eligible = { localId: string; createdAt: number; programPid: number; epoch: string };
const stale = (): GuardedIdleCloseResult => ({ outcome: "staleTarget" });
export function checkIdleTarget(current: LiveTarget | undefined, p: Omit<GuardedIdleCloseRequest, "operationId">): Eligible | GuardedIdleCloseResult {
  if (!current) return stale();
  const { agent: a, terminal: term, activityRevision } = current;
  const createdAt = term.created_ms;
  const programPid = a.programPid;
  if (a.source !== "hc" || a.key !== p.agent || agentKey(a.deviceId, a.source, a.localId) !== p.agent ||
      term.address !== a.localId || !p.expectedSessionKey || p.expectedSessionKey !== a.sessionKey ||
      (p.expectedClearBoundaryTs ?? 0) !== (a.sessionClearedAt ?? 0) ||
      !validInt(programPid) || !programPid || programPid !== term.foreground?.pid ||
      !validInt(createdAt) || !createdAt) return stale();

  if (current.busy || inspectOngoingGoalFromTarget(current) !== null || !isKnownAgentHarness(a.harness) || a.status !== p.expectedStatus || term.status?.state !== p.expectedStatus ||
      term.state !== "live" || term.status.kind || a.statusKind || a.subscreen || a.interaction || a.errored ||
      a.dormant || a.isShell !== false || a.exitedToShell || (a.queued ?? 0) !== 0 || a.queuedItems?.length ||
      a.queuedText || a.queuedSince !== undefined || (a.subagentsWorking ?? 0) !== 0 ||
      (a.subagents && a.subagentsWorking === undefined)) return { outcome: "notEligible", currentStatus: a.status };
  return {
    localId: a.localId, createdAt, programPid,
    epoch: JSON.stringify([createdAt, programPid, a.harness, a.turn, a.statusSince, term.turn, term.status_ms, activityRevision]),
  };
}

type Receipt = { fingerprint: string; flight: Promise<GuardedIdleCloseResult>; settled: boolean };

export class GuardedIdleClose {
  private readonly control: Control;
  private readonly receipts = new Map<string, Receipt>();
  private readonly inFlight = new Set<string>();

  constructor(control: Control) { this.control = control; }

  supported(): boolean {
    const adapter = this.control.backend();
    return adapter?.kind === "atomic_idle_v1" && typeof adapter.inspect === "function" &&
      typeof adapter.compareAndClose === "function";
  }

  async run(params: GuardedIdleCloseRequest, from: string): Promise<GuardedIdleCloseResult> {
    this.control.authorize(from);
    const p = request(params);
    const adapter = this.control.backend();
    if (!adapter || !this.supported()) return { outcome: "unsupported" };
    const id = JSON.stringify([from, p.operationId]);
    const fingerprint = JSON.stringify([p.agent, p.expectedStatus, p.expectedSessionKey, p.expectedClearBoundaryTs ?? 0]);
    const previous = this.receipts.get(id);
    if (previous) return previous.fingerprint === fingerprint ? previous.flight : stale();
    if (this.inFlight.has(p.agent)) return { outcome: "notEligible" };
    if (this.receipts.size >= MAX_GESTURES) {
      const oldest = [...this.receipts].find(([, r]) => r.settled);
      if (!oldest) return { outcome: "notEligible" };
      this.receipts.delete(oldest[0]);
    }
    this.inFlight.add(p.agent);
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const deadline = new Promise<GuardedIdleCloseResult>(resolve => {
      timer = setTimeout(() => {
        controller.abort();
        resolve({ outcome: "unknownOutcome" });
      }, GUARDED_IDLE_TIMEOUT_MS);
    });
    const flight = Promise.race([deadline, Promise.resolve().then(() => this.close(p, from, adapter, controller.signal))]);
    const receipt = { fingerprint, flight, settled: false };
    this.receipts.set(id, receipt);
    try { return await flight; }
    finally { clearTimeout(timer!); receipt.settled = true; this.inFlight.delete(p.agent); }
  }

  private async close(p: GuardedIdleCloseRequest, from: string, adapter: GuardedTerminalBackend, signal: AbortSignal): Promise<GuardedIdleCloseResult> {
    this.control.authorize(from);
    const first = checkIdleTarget(this.control.live(p.agent), p);
    if ("outcome" in first) return first;
    let current: AtomicIdleSnapshot | null;
    try { current = await adapter.inspect(first.localId, signal); }
    catch { return { outcome: "notEligible" }; }
    if (!current || !isRef(current.revision) || current.localId !== first.localId || current.createdAt !== first.createdAt ||
        current.programPid !== first.programPid || current.sessionKey !== p.expectedSessionKey ||
        current.clearBoundaryTs !== (p.expectedClearBoundaryTs ?? 0)) return stale();
    if (current.status !== p.expectedStatus || current.activeChildren !== 0 || current.queuedInputs !== 0 ||
        current.interaction !== false) return { outcome: "notEligible", currentStatus: current.status };

    const unchanged = () => {
      if (signal.aborted) return false;
      try { this.control.authorize(from); } catch { return false; }
      const last = checkIdleTarget(this.control.live(p.agent), p);
      return this.control.backend() === adapter && "epoch" in last && last.epoch === first.epoch;
    };
    if (!unchanged()) return stale();
    const expected = Object.freeze({ ...current });
    let approved = false;
    let pending = true;
    try {
      const outcome = await adapter.compareAndClose({
        actor: from, operationId: p.operationId, expected, signal,
        authorized: () => (approved = pending && unchanged()),
      });
      if (outcome === "closed" && approved && !signal.aborted) {
        this.control.closed(p.agent, expected);
        return { outcome };
      }
      if (outcome === "staleTarget" || outcome === "notEligible" || outcome === "unsupported") return { outcome };
      return { outcome: "unknownOutcome" };
    } catch {
      // An exception might follow a committed close. Never replay the command or expose backend text.
      return { outcome: "unknownOutcome" };
    } finally { pending = false; }
  }
}
