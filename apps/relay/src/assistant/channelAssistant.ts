/** Inbound adapter contract. The phone does not need turn orchestration or writable bot storage. */
import type { AssistantItem, AssistantOrigin, AssistantSettings, ProjectBotRecord, SocialPhoneChannel, SocialPhoneMessageAttachment } from "@herdr-pocket/protocol";
import type { BridgeDelivery } from "./bridgeReplySemantics.ts";
import type { BoundedChannelContext } from "./channelContextBoundary.ts";

export interface InboundChannelMessage {
  text: string;
  origin: AssistantOrigin;
  senderRole?: "owner" | "external" | "system";
  isMentioned?: boolean;
  coalesceWindowMs?: number;
  flushImmediately?: boolean;
  bypassSideJudge?: boolean;
  priorPartitionContext?: BoundedChannelContext;
  phoneActive?: () => boolean;
  phoneConsultAllowed?: () => boolean;
  phoneSignal?: AbortSignal;
  inboundImages?: ReadonlyArray<{ mimeType: string; data: string }>;
  traceId?: string;
}

export interface PromotedSocialExcerpt {
  threadId: string;
  channelLabel: string;
  title: string;
  excerpt: string;
  note?: string;
  actor?: string;
}

export interface ChannelAssistant {
  settings(): Pick<AssistantSettings, "customName" | "avatarId">;
  readonly projectBots: {
    readonly store: {
      listBots(): readonly ProjectBotRecord[];
      getBot(id: string): ProjectBotRecord | null;
      readonly collaboration: { generation(id: string): string | undefined };
    };
  };
  ingestChannelMessage(req: InboundChannelMessage): Promise<{ reply: string }>;
  appendPromotedSocialExcerpt(input: PromotedSocialExcerpt): AssistantItem;
}

export interface BridgeInput {
  channel: SocialPhoneChannel;
  connectorId?: string;
  bindingId?: string;
  assistantId?: string;
  roomId: string;
  externalThreadId?: string;
  chatType?: "group" | "dm" | "thread";
  title?: string;
  avatarUrl?: string;
  senderId?: string;
  senderName?: string;
  senderAvatarUrl?: string;
  senderRole: "owner" | "external";
  text?: string;
  /** Optional inbox display text when different from honest `text` sent to the model (e.g. unread media/card). */
  displayText?: string;
  attachments?: SocialPhoneMessageAttachment[];
  inboundImages?: ReadonlyArray<{ mimeType: string; data: string }>;
  traceId?: string;
  externalMessageId?: string;
  origin: AssistantOrigin;
  isMentioned?: boolean;
  bypassSideJudge?: boolean;
  /** Optional isolated reply runner (e.g. project bot executor) preserving thread storage & takeover guards. */
  askOverride?: () => Promise<string>;
  /** Optional real transport delivery callback invoked AFTER takeover recheck & BEFORE recording `"sent"`. */
  deliverReply?: BridgeDelivery;
}
