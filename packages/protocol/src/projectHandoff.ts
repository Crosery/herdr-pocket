import { ASSISTANT_FIVE_LAYER_LIMITS } from "./assistantFiveLayer.ts";
import { PROJECT_BOT_LIMITS } from "./projectBot.ts";
import type { ProjectStatusTarget } from "./projectStatus.ts";

/** Relay-internal. No prompt goes to the computer on discovery. Authorization
 * binds one host-selected session, not a writable capability for any viewer. */
export type ProjectHandoffRequest =
  | { stage: "prepare"; target: ProjectStatusTarget }
  | { stage: "submit"; leaseId: string; agent: string; task: string };

export type ProjectHandoffLease = { state: "prepared"; leaseId: string; agent: string };
export type ProjectHandoffResult =
  | ProjectHandoffLease
  | { state: "submitted"; agent: string; leaseId: string }
  | { state: "unavailable" | "changed" | "unknown" };
export interface ProjectHandoffRpc {
  params: ProjectHandoffRequest;
  result: ProjectHandoffResult;
}

export const PROJECT_HANDOFF_LEASE_MS = ASSISTANT_FIVE_LAYER_LIMITS.safetyApprovalTtlMs;

/** A prompt must be a single data field, not a sequence of TUI keys. */
export function plainProjectTask(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= PROJECT_BOT_LIMITS.maxFieldChars &&
    value === value.trim() && !value.startsWith("/") && !/[\p{Cc}\p{Cf}\u2028\u2029]/u.test(value);
}
