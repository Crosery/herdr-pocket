import type { AcpPromptImageBlock } from "./acpCatalog.ts";

export interface AcpFallbackCandidate {
  harness?: string;
  model?: string;
  effort?: string;
}

/** Tool permission policy inside ACP ("auto" approves safe/non-destructive ops; "full" approves non-destructive local tools with catastrophic guardrails; "ask" requires confirmation). */
export type AcpPermissionMode = "auto" | "ask" | "full";

/** Room for a handoff packet, six recent messages and their role labels; never a second transcript. */
export const ACP_RECOVERY_CONTEXT_MAX_CHARS = 16 * 1024;

export interface AcpPromptParams {
  sessionKey: string;
  prompt: string;
  /** Redacted, bounded prior text. Never system instructions. Only used for a fresh automatic recovery. */
  recoveryContext?: string;
  system?: string;
  harness: string;
  model?: string;
  effort?: string;
  fallbacks?: AcpFallbackCandidate[];
  /** Explicitly allow Relay Model Mode fallback when all local ACP candidates fail for retryable reasons. */
  fallbackToRelayModel?: boolean;
  /** Optional screenshot/image blocks forwarded natively when supported by the target harness. */
  images?: AcpPromptImageBlock[];
  permissionMode?: AcpPermissionMode;
  /** When true, Relay owns the tool loop (Relay Tool Bridge); disable native harness tools (e.g. Bash/Grep/Read). */
  disableNativeTools?: boolean;
  /** When true (e.g. immediately after explicit engine/model switch), clear stale cooldown for the primary candidate before attempting. */
  clearCooldown?: boolean;
  /** When true (e.g. after structured context handoff compression), evict any auto-resumed session and open a fresh session/new. */
  forceNewSession?: boolean;
  cwd?: string;
  timeoutMs?: number;
  /** Optional stream token; when present, hostd pushes incremental `acp_stream` frames during execution. */
  streamId?: string;
}
