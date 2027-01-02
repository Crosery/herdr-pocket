import type { AgentStatus } from "./agentIdentity.ts";

/** Session-scoped advertisements. Never infer support from a version, a cached device, or the presence of terminal.kill. */
export interface HostCapabilities {
  guardedIdleClose?: boolean;
  workspaceImport?: boolean;
  /** True when hostd runs the background daemon transient-error auto-resume engine. */
  transientAutoResume?: boolean;
  /** True when hostd supports atomic `host.migrateServer` relay cutover. */
  serverMigration?: boolean;
}

export function hostCapabilities(value: unknown): HostCapabilities | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const caps = value as Record<string, unknown>;
  return {
    guardedIdleClose: caps.guardedIdleClose === true,
    workspaceImport: caps.workspaceImport === true,
    ...(caps.transientAutoResume === true ? { transientAutoResume: true } : {}),
    ...(caps.serverMigration === true ? { serverMigration: true } : {}),
  };
}

export interface GuardedIdleCloseRequest {
  agent: string;
  /** Unique per user gesture. A retry must carry the original id and preconditions. */
  operationId: string;
  expectedStatus: Extract<AgentStatus, "idle" | "done">;
  expectedSessionKey?: string;
  expectedClearBoundaryTs?: number;
}

export type GuardedIdleCloseResult =
  | { outcome: "closed" }
  | { outcome: "notEligible" | "staleTarget" | "unsupported" | "unknownOutcome"; currentStatus?: AgentStatus; reason?: string };

export interface GuardedIdleCloseRpc {
  params: GuardedIdleCloseRequest;
  result: GuardedIdleCloseResult;
}
