import type { OmpModelRole } from "./modelsMeta.ts";
import type { ModelSwitchTarget } from "./agentIdentity.ts";

export type ModelSwitchVerificationStatus = "confirmed" | "fallback" | "dispatched_unconfirmed" | "rejected" | "failed";

export interface ModelSwitchOutcome {
  ok: boolean;
  status: ModelSwitchVerificationStatus;
  requestedModel?: string;
  appliedModel?: string;
  requestedEffort?: string;
  appliedEffort?: string;
  reason?: string;
  fallbackFrom?: string;
  /** Local diagnostic only. Do not forward terminal buffers to viewers. */
  observedText?: string;
  verifiedAt?: number;
}

/** Keep the legacy transport acknowledgement separate from actual application. */
export type ModelSwitchReceipt = Partial<Omit<ModelSwitchOutcome, "ok" | "observedText">> & {
  outcome?: Omit<ModelSwitchOutcome, "observedText">;
};

export interface ModelSwitchRpc {
  params: { agent: string; modelId?: string; thinkingLevel?: string; roleSlot?: OmpModelRole; target?: ModelSwitchTarget };
  result: ModelSwitchReceipt & { ok: true; application?: "observed" | "submitted" | "configured"; currentModel?: string; currentThinking?: string; modelRoles?: Record<string, string>; note?: string };
}
