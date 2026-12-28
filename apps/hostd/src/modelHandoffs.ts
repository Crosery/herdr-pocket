import { canonicalUnifloHarnessId, type Agent, type ModelSwitchHandoff } from "@herdr-pocket/protocol";
import { matchesPty } from "./agentPty.ts";
import { HcAdapter, type HcTerminal } from "./hc.ts";
import { extractSessionIdFromArgv, isActualBareShell } from "./sessionRestore.ts";
import type { ResumeModelPlan } from "./resumeModelPlan.ts";

interface Passage {
  original: Agent;
  owner: HcTerminal;
  plan: ResumeModelPlan;
  launched: boolean;
  candidatePid?: number;
  verified?: Extract<ModelSwitchHandoff, { phase: "resumed" }>;
  turn?: number;
}

export function samePane(owner: HcTerminal, next?: HcTerminal): next is HcTerminal {
  return !!next && next.state === "live" && !!owner.pid && !!owner.created_ms &&
    owner.pid === next.pid && owner.created_ms === next.created_ms && matchesPty(next, owner);
}

function matchesChild(p: Passage, t: HcTerminal): boolean {
  const pid = t.foreground?.pid;
  return !!pid && p.launched && samePane(p.owner, t) && pid !== p.owner.pid && pid !== p.original.programPid &&
    (!p.candidatePid || p.candidatePid === pid) && canonicalUnifloHarnessId(HcAdapter.harness(t)) === p.plan.harness &&
    extractSessionIdFromArgv(t.foreground?.argv) === p.plan.id;
}

/** Projection only. Never inject the old identity into Host.resolve,
 * foreground verification, authorization checks or the session index. */
export class ModelHandoffs {
  private readonly entries = new Map<string, Passage>();

  begin(original: Agent, owner: HcTerminal, plan: ResumeModelPlan) {
    const p: Passage = { original, owner, plan, launched: false };
    this.entries.set(original.key, p);
    const current = () => {
      if (this.entries.get(original.key) !== p) throw new Error("原终端已更换，已停止续接");
    };
    return {
      current,
      launch: () => { current(); p.launched = true; },
      accept: (t: HcTerminal) => {
        current();
        if (!matchesChild(p, t)) throw new Error("续接进程与原会话不匹配");
        p.candidatePid = t.foreground!.pid!;
      },
      confirm: (next: Agent, t: HcTerminal) => {
        current();
        if (!matchesChild(p, t) || p.candidatePid !== next.programPid || !next.programPid || !original.programPid ||
            next.key !== original.key || next.deviceId !== original.deviceId || next.source !== "hc" ||
            canonicalUnifloHarnessId(next.harness) !== plan.harness || next.sessionKey !== plan.sessionKey ||
            next.sessionClearedAt !== original.sessionClearedAt || next.isShell || next.exitedToShell) {
          throw new Error("续接归属未确认，请重新连接");
        }
        p.turn = next.turn;
        p.verified = { phase: "resumed", fromPid: original.programPid, toPid: next.programPid,
          sessionKey: plan.sessionKey, sessionClearedAt: original.sessionClearedAt };
      },
      finish: () => { if (!p.verified && this.entries.get(original.key) === p) this.entries.delete(original.key); },
    };
  }

  /** Keep a previous /clear boundary only over an explicitly identified
   * resumed argv. A reused address or another CLI must get a fresh identity. */
  continuation(key: string, t: HcTerminal) {
    const p = this.entries.get(key);
    return p && matchesChild(p, t) ? p.plan.sessionKey : undefined;
  }

  project(agents: Agent[], terminals: ReadonlyMap<string, HcTerminal>): Agent[] {
    if (!this.entries.size) return agents;
    const missing = new Set(this.entries.keys());
    const result = agents.map((agent): Agent => {
      const p = this.entries.get(agent.key);
      if (!p) return agent;
      missing.delete(agent.key);
      const t = terminals.get(agent.localId);
      const keep = samePane(p.owner, t) && agent.source === "hc" && agent.deviceId === p.original.deviceId &&
        agent.sessionClearedAt === p.original.sessionClearedAt && (!agent.sessionKey || agent.sessionKey === p.plan.sessionKey);
      if (keep && p.verified && agent.programPid === p.verified.toPid && agent.turn === p.turn &&
          agent.sessionKey === p.plan.sessionKey && !agent.isShell && !agent.exitedToShell && matchesChild(p, t)) {
        return { ...agent, modelHandoff: p.verified };
      }
      if (keep && !p.verified && !agent.interaction && !agent.subscreen && !agent.statusKind &&
          (t.foreground?.pid === p.original.programPid || isActualBareShell(t) || matchesChild(p, t) || !t.foreground)) {
        return { ...p.original, status: "idle", errored: false, modelHandoff: { phase: "resuming" as const } };
      }
      this.entries.delete(agent.key);
      return agent;
    });
    for (const key of missing) this.entries.delete(key);
    return result;
  }
}
