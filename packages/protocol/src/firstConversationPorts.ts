import type { FirstProfile } from "./firstMeetingNotes.ts";

export type FirstWriteResult = "saved" | "conflict" | "unavailable";
export interface FirstConversationPorts {
  /** A synchronous identity fence, checked before and after each await. */
  current(): boolean;
  save(profile: FirstProfile, expected: number): Promise<FirstWriteResult>;
  /** Acknowledgement of an explicit request, not a fabricated answer. */
  send?(text: string): Promise<void>;
}
