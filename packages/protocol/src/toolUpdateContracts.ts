import type { AgentSource } from "./agentIdentity.ts";
import type { GuardedUpdateMode, HostToolId, HostTools, ToolUpdateJobSnapshot } from "./deviceContracts.ts";

/** The live client and its in-memory counterpart implement exactly these three methods. */
export interface ToolUpdateMethods {
  "host.info": {
    params: Record<string, never>;
    /**
     * `tools`: versions of the programs this host works with (see HostTools). `files`: this host
     * answers `files.list` / `files.read`.
     */
    result: { name: string; platform: string; sources: AgentSource[]; version: string; hcVersion?: string; tools?: HostTools; files?: boolean };
  };
  "tools.update": {
    /** Omit mode for the existing explicit per-component update. Never send a fleet request to a host without tools.guard. */
    params: { targets?: HostToolId[]; waitMs?: number; mode?: GuardedUpdateMode; force?: boolean };
    result: ToolUpdateJobSnapshot;
  };
  "tools.updateStatus": {
    params: { jobId?: string };
    result: ToolUpdateJobSnapshot | null;
  };
}
