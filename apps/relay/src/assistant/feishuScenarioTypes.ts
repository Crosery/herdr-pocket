import type { FeishuBindingRecord, FeishuRoomPolicyRecord } from "./feishuBindingStore.ts";

export interface ArbiterCandidatePublicCard {
  binding: FeishuBindingRecord;
  policy: FeishuRoomPolicyRecord;
  displayName: string;
  role: string;
  specialty: string;
  skills: string[];
  mentionedDirectly: boolean;
}

export interface ArbiterModelCapabilityDescriptor {
  isLocalModel: boolean;
  supportsIsolatedSession: boolean;
  supportsToolFreeMode: boolean;
  supportsHistoryFreeMode: boolean;
  supportsCancellation: boolean;
  supportsStructuredOutput: boolean;
}

export interface FeishuSocialDelivery {
  recordSocialFailure?: (input: {
    assistantId: string; bindingId: string; roomId: string; externalThreadId?: string;
    replyToMessageId: string; phase: "failed" | "unverified"; error?: string;
  }) => void;
  recordSocialActivity?: (input: {
    assistantId: string; bindingId: string; roomId: string; externalThreadId?: string;
    replyToMessageId: string; phase: "drafting" | "sending" | "reading" | "pending_approval"; detail?: string; settled?: boolean;
  }) => void;
}
