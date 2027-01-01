import type { AssistantConnectorLiveState } from "./connectorContracts.ts";

export const SOCIAL_PHONE_PROTOCOL_VERSION = 1 as const;
/** Keep the same rolling deduplication window at the activity source and on connected viewers. */
export const SOCIAL_PHONE_ACTIVITY_WINDOW = 256;
export const SOCIAL_PHONE_SKIN_SCHEMA_VERSION = 1 as const;

export type SocialPhoneChannel = "feishu" | "wechat" | "qq" | "dingtalk" | "wecom";

export const SOCIAL_PHONE_CHANNELS: readonly SocialPhoneChannel[] = [
  "feishu",
  "wechat",
  "qq",
  "dingtalk",
  "wecom",
] as const;

export type SocialPhoneThreadStatus = "unreplied" | "replied" | "pending_approval" | "taken_over";

export type SocialPhoneDeliveryState = "sent" | "failed" | "unverified";

export type SocialPhoneActivityPhase =
  | "reading"
  | "drafting"
  | "pending_approval"
  | "sending"
  | "sent"
  | "failed"
  | "unverified";

export type SocialPhoneApprovalResolution = "approved" | "edited_and_sent" | "rejected" | "expired" | "unverified";

export interface SocialPhoneMessageAttachment {
  id: string;
  kind: "image" | "file" | "audio" | "video";
  mimeType?: string;
  url?: string;
  fileKey?: string;
  name?: string;
  width?: number;
  height?: number;
  sizeBytes?: number;
  caption?: string;
}

export interface SocialPhoneAccount {
  id: string;
  assistantId: string;
  bindingId?: string;
  connectorId: string;
  channel: SocialPhoneChannel;
  channelLabel: string;
  botName: string;
  avatarUrl?: string;
  appIdMasked?: string;
  liveState: AssistantConnectorLiveState;
  ownerPaired?: boolean;
  enabled: boolean;
  scenario?: string;
  updatedAt: number;
}

export interface SocialPhoneAssistantIdentity {
  id: string;
  kind: "main" | "project";
  name: string;
  roleLabel: string;
  avatarId?: string;
  avatarUrl?: string;
  color?: string;
  generation?: number;
  generationUid?: string;
  connectedChannels: SocialPhoneChannel[];
  accounts: SocialPhoneAccount[];
}

export interface SocialPhoneMessage {
  id: string;
  threadId: string;
  assistantId: string;
  bindingId: string;
  channel: SocialPhoneChannel;
  roomId: string;
  senderKind: "external" | "assistant" | "owner_takeover";
  senderId?: string;
  senderName: string;
  senderAvatarUrl?: string;
  text: string;
  attachments?: SocialPhoneMessageAttachment[];
  externalMessageId?: string;
  replyToMessageId?: string;
  quote?: string;
  deliveryState?: SocialPhoneDeliveryState;
  deliveryError?: string;
  statusTag?: string;
  createdAt: number;
}

export interface SocialPhoneApproval {
  approvalId: string;
  source: "feishu_pending" | "social_phone";
  threadId: string;
  assistantId: string;
  bindingId: string;
  channel: SocialPhoneChannel;
  roomId: string;
  targetMessageId?: string;
  actionKind: string;
  version: number;
  contentDigest: string;
  identityLine: string;
  draftText: string;
  reason: string;
  expiresAt: number;
  createdAt: number;
  resolved?: SocialPhoneApprovalResolution;
  resolvedAt?: number;
  resolvedBy?: string;
  deliveryState?: SocialPhoneDeliveryState;
  externalMessageId?: string;
  finalText?: string;
}

export interface SocialPhoneThread {
  id: string;
  assistantId: string;
  bindingId: string;
  connectorId?: string;
  channel: SocialPhoneChannel;
  channelLabel: string;
  roomId: string;
  externalThreadId?: string;
  chatType: "group" | "dm" | "thread";
  title: string;
  avatarInitial: string;
  groupAvatarUrl?: string;
  accountAvatarUrl?: string;
  senderSummary: string;
  snippet: string;
  unreadCount: number;
  status: SocialPhoneThreadStatus;
  takenOver: boolean;
  takenOverAt?: number;
  takenOverBy?: string;
  lastMessageAt: number;
  updatedAt: number;
  messages: SocialPhoneMessage[];
  /** Oldest message in this page, only when a previous page exists. */
  beforeMessageId?: string;
  pendingApproval?: SocialPhoneApproval;
}

export interface SocialPhoneActivityEvent {
  /** Stable across distinct operations during one originating reply. */
  turnId?: string;
  /** Snapshots are history, not a request for a fresh preview. */
  isReplay?: boolean;
  settled?: boolean;
  opId: string;
  seq: number;
  assistantId: string;
  channel: SocialPhoneChannel;
  threadId: string;
  phase: SocialPhoneActivityPhase;
  targetLabel: string;
  detail?: string;
  ts: number;
}

export interface SocialPhoneSkinPalette {
  bezelBg: string;
  bezelBorder: string;
  screenBg: string;
  headerBg: string;
  bubbleIncomingBg: string;
  bubbleIncomingFg: string;
  bubbleOutgoingBg: string;
  bubbleOutgoingFg: string;
  accent: string;
  accentSoft: string;
  muted: string;
}

/** Versioned pure-data skin package schema for the Assistant Phone bezel & chat theme (no code/HTML/URLs). */
export interface SocialPhoneSkinPackage {
  schemaVersion: typeof SOCIAL_PHONE_SKIN_SCHEMA_VERSION;
  skinId: string;
  name: string;
  version: string;
  author?: string;
  description?: string;
  palette: SocialPhoneSkinPalette;
  geometry?: {
    borderRadiusPx?: number;
    bezelWidthPx?: number;
    notchStyle?: "island" | "pill" | "minimal" | "none";
  };
  typography?: {
    fontScale?: number;
    compactDensity?: boolean;
  };
}

export interface SocialPhoneStateResponse {
  ok: true;
  version: typeof SOCIAL_PHONE_PROTOCOL_VERSION;
  assistants: SocialPhoneAssistantIdentity[];
  accounts: SocialPhoneAccount[];
  threads: SocialPhoneThread[];
  /** Per-assistant continuations, including assistants missing from this page. */
  nextThreadPages?: SocialPhoneThreadCursor[];
  approvals: SocialPhoneApproval[];
  recentActivity: SocialPhoneActivityEvent[];
  onlineChannelCount: number;
  generatedAt: number;
}

export interface SocialPhoneThreadCursor {
  assistantId: string;
  before?: { at: number; id: string };
}
