import { SHELL_HARNESSES } from "@herdr-pocket/protocol";
import { launcherName, matchesPty } from "./agentPty.ts";
import type { HcTerminal } from "./hcContract.ts";
import type { HcSendOptions } from "./pasteEnterGuard.ts";

interface TerminalInspection {
  readonly terminals: ReadonlyMap<string, HcTerminal>;
  inspectTerminal(address: string): Promise<HcTerminal | undefined>;
}

export type AgentPasteOptions = HcSendOptions & { checkInspected?: (current: HcTerminal) => void };

/** A subscribed terminal can lag a PTY ownership change. A cached match is
 * only a veto check; each write also needs its own affirmative core reply. */
export function guardAgentPaste(hc: TerminalInspection, address: string, target: HcTerminal, opts: AgentPasteOptions, requested?: string): void {
  const { pid, created_ms, foreground } = target;
  const { pid: agentPid, argv: [executable] = [] } = foreground ?? {};
  const check = (current?: HcTerminal) => {
    if (
      !pid || !agentPid || agentPid === pid || !executable ||
      SHELL_HARNESSES.has(launcherName(executable).toLowerCase()) ||
      current?.address !== address || current.state !== "live" ||
      current.pid !== pid || current.created_ms !== created_ms || !matchesPty(current, target, requested) ||
      current.foreground?.pid !== agentPid || current.foreground.argv?.[0] !== executable
    ) throw new Error("agent foreground changed");
    opts.checkInspected?.(current);
  };
  const { checkTarget, verifyForeground } = opts;
  opts.verifyForeground = async () => {
    if (!opts.restartEcho && !opts.checkInspected) await verifyForeground?.();
    check(await hc.inspectTerminal(address));
    if (opts.restartEcho || opts.checkInspected) await verifyForeground?.();
  };
  opts.checkTarget = () => {
    check(hc.terminals.get(address));
    checkTarget?.();
    // Even a new terminal.get can briefly describe a reaped foreground.
    // Signal 0 probes existence only. Do not yield again before the write.
    if (!agentPid || agentPid < 1 || !Number.isSafeInteger(agentPid)) throw new Error("agent foreground unknown");
    try {
      process.kill(agentPid, 0);
    } catch {
      throw new Error("agent foreground unavailable");
    }
  };
}
