import { randomUUID } from "node:crypto";
import {
  PROJECT_BOT_LIMITS, PROJECT_HANDOFF_LEASE_MS, SHELL_HARNESSES, plainProjectTask,
  type Agent, type ProjectHandoffRequest, type ProjectHandoffResult, type ProjectStatusTarget,
} from "@herdr-pocket/protocol";
import { launcherName } from "./agentPty.ts";
import { checkIdleTarget, type LiveTarget } from "./guardedIdleClose.ts";
import { HcAdapter, type HcTerminal } from "./hc.ts";
import { isProjectTarget, readBoundProject, readProjectSnapshot, type ProjectSource } from "./projectStatus.ts";
import { RpcFailure } from "./sessionRpc.ts";
import { importPathAccess } from "./workspaceImportPaths.ts";

interface Source extends ProjectSource {
  core?: HcAdapter;
  writable: boolean;
  connected: boolean;
  connection: object | null;
}
interface Control {
  source(): Source;
  live(key: string, ownQueue: boolean): LiveTarget | undefined;
  serialize<T>(agent: Agent, task: () => Promise<T>): Promise<T>;
}
interface Lease {
  target: ProjectStatusTarget;
  connection: Source["connection"];
  deadline: number;
  agent: string;
  project: string;
  epoch: string;
  turn: string;
}

const changed = { state: "changed" } as const;
const unavailable = { state: "unavailable" } as const;

// The cached host record is a veto, never the sole authorization for input. Bind
// both the raw core response and the calibrated host record to this exact turn.
function identity(current: LiveTarget | undefined, fresh: HcTerminal) {
  if (!current) return;
  const { agent: a, terminal } = current;
  if (a.status !== "idle" && a.status !== "done") return;
  if (!a.cwd || !a.sessionKey || terminal.parent || fresh.parent) return;
  const expected = {
    agent: a.key, expectedStatus: a.status, expectedSessionKey: a.sessionKey, expectedClearBoundaryTs: a.sessionClearedAt,
  };
  const cached = checkIdleTarget(current, expected);
  const observed = checkIdleTarget({ ...current, terminal: fresh }, expected);
  const exe = fresh.foreground?.argv?.[0];
  if (!("epoch" in cached) || !("epoch" in observed) || cached.epoch !== observed.epoch ||
      !exe || SHELL_HARNESSES.has(launcherName(exe).toLowerCase()) ||
      !Number.isSafeInteger(fresh.pid) || !fresh.pid || fresh.pid < 1 || fresh.pid === a.programPid ||
      fresh.pid !== terminal.pid || terminal.foreground?.argv?.[0] !== exe ||
      !fresh.foreground?.cwd || terminal.foreground?.cwd !== fresh.foreground.cwd ||
      HcAdapter.harness(fresh) !== a.harness || HcAdapter.harness(terminal) !== a.harness ||
      a.turn !== fresh.turn || (a.turn === undefined
        ? !Number.isSafeInteger(fresh.status_ms) || fresh.status_ms! <= 0
        : !Number.isSafeInteger(a.turn) || a.turn < 0)) return;
  const turn = JSON.stringify([a.key, a.sessionKey, a.sessionClearedAt, observed.createdAt, observed.programPid,
    a.turn ?? fresh.status_ms]);
  return { turn, epoch: JSON.stringify([turn, cached.epoch, a.cwd, fresh.foreground.cwd, fresh.pid, exe]) };
}

/** One short-lived grant for one local session. No user text is stored here.
 * Never launch, wake a shell, retry a possibly accepted write or pick a replacement. */
export class ProjectHandoff {
  private readonly control: Control;
  private readonly leases = new Map<string, Lease>();
  private readonly inFlight = new Set<string>();
  private readonly spent = new Map<string, { turn: string; retainUntil: number }>();

  constructor(control: Control) { this.control = control; }

  status(target: ProjectStatusTarget, from: string) {
    return readBoundProject(this.control.source(), target, from);
  }

  private stillBound(lease: Lease, ownQueue: boolean, inspected: HcTerminal) {
    const s = this.control.source();
    if (!s.core || !s.writable || !s.connected || s.connection !== lease.connection || Date.now() >= lease.deadline) return false;
    return identity(this.control.live(lease.agent, ownQueue), inspected)?.epoch === lease.epoch;
  }

  private async prepare(source: Source, target: ProjectStatusTarget): Promise<ProjectHandoffResult> {
    if (!source.connected || !isProjectTarget(target, source.deviceId)) return unavailable;
    const snapshot = await readProjectSnapshot(source, target, await importPathAccess(source));
    if (!snapshot) return unavailable;
    const now = Date.now();
    for (const [id, entry] of this.leases) {
      if (entry.deadline <= now || entry.connection !== source.connection) this.leases.delete(id);
    }
    if (this.leases.size >= PROJECT_BOT_LIMITS.maxBots) return unavailable;
    const present = new Set(source.agents().map(a => a.key));
    // A refresh may briefly omit a live session. Losing sight of it cannot rearm
    // an already reviewed turn, even when other leases are still outstanding.
    for (const [agent, entry] of this.spent) {
      if (entry.retainUntil <= now && !present.has(agent)) this.spent.delete(agent);
    }
    const choices = [...snapshot.eligible].sort(([ka, a], [kb, b]) =>
      Number(a.status?.state === "done") - Number(b.status?.state === "done") || ka.localeCompare(kb));
    for (const [agent, terminal] of choices) {
      if (this.inFlight.has(agent)) continue;
      const proof = identity(this.control.live(agent, false), terminal);
      if (!proof || proof.turn === this.spent.get(agent)?.turn) continue;
      const lease: Lease = {
        ...proof, agent, project: snapshot.generation, target, connection: source.connection,
        deadline: now + PROJECT_HANDOFF_LEASE_MS,
      };
      if (!this.stillBound(lease, false, terminal)) continue;
      const leaseId = randomUUID();
      this.leases.set(leaseId, lease);
      return { state: "prepared", agent, leaseId };
    }
    return unavailable;
  }

  private async inspect(lease: Lease, ownQueue: boolean) {
    const source = this.control.source();
    if (!source.connected || source.connection !== lease.connection || !source.writable || !source.core) return;
    const snapshot = await readProjectSnapshot(source, lease.target, await importPathAccess(source));
    const fresh = snapshot?.eligible.get(lease.agent);
    if (!fresh || snapshot?.generation !== lease.project || !this.stillBound(lease, ownQueue, fresh)) return;
    return fresh;
  }

  async run(p: ProjectHandoffRequest, from: string): Promise<ProjectHandoffResult> {
    const source = this.control.source();
    if (from !== "relay" || !source.writable) throw new RpcFailure("forbidden", "仅接受已确认的项目接力");
    if (p?.stage === "prepare") {
      if (Object.keys(p).length !== 2) return unavailable;
      try { return await this.prepare(source, { ...p.target }); }
      catch { return unavailable; }
    }
    if (p?.stage !== "submit") return changed;
    const { agent, leaseId, task } = p;
    const lease = this.leases.get(leaseId);
    this.leases.delete(leaseId);
    if (!lease || lease.agent !== agent || Object.keys(p).length !== 4 || !plainProjectTask(task) ||
        this.inFlight.has(agent) || this.spent.get(agent)?.turn === lease.turn) return changed;
    this.inFlight.add(agent);
    let attempted = false;
    try {
      const fresh = await this.inspect(lease, false);
      const live = this.control.live(agent, false);
      if (!fresh || !live || !source.core || !this.stillBound(lease, false, fresh)) return changed;
      const core = source.core;
      return await this.control.serialize<ProjectHandoffResult>(live.agent, async () => {
        const checkTarget = (current = fresh) => {
          if (!this.stillBound(lease, true, current)) throw new Error("项目接力目标已改变");
        };
        const verifyForeground = async () => {
          if (!await this.inspect(lease, true)) throw new Error("工作区已改变");
        };
        checkTarget();
        for (const [id, pending] of this.leases) if (pending.agent === agent) this.leases.delete(id);
        this.spent.set(agent, { turn: lease.turn, retainUntil: Date.now() + PROJECT_HANDOFF_LEASE_MS });
        attempted = true;
        await core.send(fresh.address, "工作区接力任务：" + task, true, {
          harness: live.agent.harness, checkTarget, checkInspected: checkTarget,
          verifyForeground, bracketedPaste: true,
        }, fresh);
        return { state: "submitted", agent, leaseId };
      });
    } catch { return attempted ? { state: "unknown" } : changed; }
    finally { this.inFlight.delete(agent); }
  }
}
