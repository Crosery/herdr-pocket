import { normalizeStatus } from "@herdr-pocket/protocol";
import { returnedShell } from "./agentPty.ts";
import type { HcTerminal } from "./hcContract.ts";

/** Compact single-line cap for fallback `Agent.preview` derived from `hc` completion `status.msg`. */
export const HC_DONE_PREVIEW_MAX_CHARS = 160;

/** Clip limit for `Agent.statusNote` while `status === "blocked"`. */
export const HC_BLOCKED_NOTE_MAX_CHARS = 300;

export interface HcCompletionMeta {
  lastTurnDone?: true;
  preview?: string;
}

/** Normalizes a blocked-state status message to a single line clipped to `HC_BLOCKED_NOTE_MAX_CHARS`. */
export function clipBlockedNote(raw: string | null | undefined): string | undefined {
  const msg = raw?.replace(/\s+/g, " ").trim();
  return msg ? (msg.length > HC_BLOCKED_NOTE_MAX_CHARS ? `${msg.slice(0, HC_BLOCKED_NOTE_MAX_CHARS)}…` : msg) : undefined;
}

/** Normalizes a `done` terminal's `status.msg` into a single-line fallback `Agent.preview` (`<= 160` chars). */
export function normalizeDonePreview(raw: string | null | undefined): string | undefined {
  if (typeof raw !== "string") return undefined;
  const cleaned = raw.replace(/\s+/g, " ").trim();
  if (!cleaned) return undefined;
  const chars = Array.from(cleaned);
  if (chars.length <= HC_DONE_PREVIEW_MAX_CHARS) return cleaned;
  return `${chars.slice(0, HC_DONE_PREVIEW_MAX_CHARS - 1).join("")}…`;
}

/**
 * Extracts completion metadata for an `hc` terminal whose underlying CLI still reports `done`,
 * independent of whether `herdr.seen` has already lowered the unread `Agent.status` to `"idle"`.
 * Exited-to-shell terminals and non-`done` states never emit `lastTurnDone` or fallback `preview`.
 */
export function extractHcCompletionMeta(t: HcTerminal, exitedToShell: boolean): HcCompletionMeta {
  if (exitedToShell || returnedShell(t) || normalizeStatus(t.status?.state) !== "done") {
    return {};
  }
  const preview = normalizeDonePreview(t.status?.msg);
  return preview ? { lastTurnDone: true, preview } : { lastTurnDone: true };
}
