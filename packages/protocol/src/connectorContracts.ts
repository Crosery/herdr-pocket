export const ASSISTANT_CONNECTOR_KINDS = ["feishu", "wechat", "wecom", "dingtalk", "slack", "telegram", "qq", "discord", "email", "rss", "webhook", "github", "calendar", "custom_api"] as const;
export type AssistantConnectorKind = (typeof ASSISTANT_CONNECTOR_KINDS)[number];

export const SOCIAL_QR_PLATFORMS = ["wechat", "feishu", "qq", "wecom", "dingtalk"] as const;
export type SocialQrPlatform = (typeof SOCIAL_QR_PLATFORMS)[number];

export type SocialProvisionStatus =
  | "starting"
  | "pending"
  | "scanned"
  | "slow_down"
  | "saving"
  | "connected"
  | "failed"
  | "cancelled"
  | "expired";

export type SocialProvisionStage = "qr.begin" | "qr.poll" | "credentials.save";

export type SocialProvisionErrorCode =
  | "network_error"
  | "timeout"
  | "http_error"
  | "provider_rejected"
  | "invalid_qr"
  | "invalid_response"
  | "access_denied"
  | "expired"
  | "verify_required"
  | "verify_blocked"
  | "credentials_invalid"
  | "credentials_save_failed"
  | "provision_failed";

export interface SocialProvisionAttemptView {
  id: string;
  platform: SocialQrPlatform;
  status: SocialProvisionStatus;
  /** Verified platform QR target URL; encoded to PNG/SVG locally by the client UI. */
  qrUrl?: string;
  /** Human-friendly scanning instruction. */
  instruction: string;
  /** Optional status detail shown under the QR code. */
  statusText?: string;
  expiresAt: number;
  createdAt: number;
  error?: string;
  errorCode?: SocialProvisionErrorCode;
  stage?: SocialProvisionStage;
  hint?: string;
  httpStatus?: number;
  providerCode?: string;
  referenceId?: string;
  connectorId?: string;
  connectorLabel?: string;
}

export interface AssistantConnectorTestResult {
  ok: boolean;
  message: string;
  testedAt: number;
}

export type AssistantConnectorLiveState =
  | "connected"
  | "connecting"
  | "reconnecting"
  | "needs_pairing"
  | "needs_credentials"
  | "expired"
  | "failed"
  | "paused";

export interface AssistantConnectorConfig {
  id: string;
  kind: AssistantConnectorKind;
  /** Optional for legacy connectors. The delivery role is independent of the provider. */
  role?: "im" | "subscription";
  accountHint?: string;
  lastTestedAt?: number;
  lastTestOk?: boolean;
  lastTestMessage?: string;
  label: string;
  enabled: boolean;
  endpoint?: string;
  /** Optional target calendar routine key / interval for RSS polling. */
  pollIntervalMin?: number;
  note?: string;
  /** Regional endpoint selector for Feishu / Lark channels. */
  region?: "feishu" | "lark";
  /** Verified bot display name fetched from the platform API. */
  botName?: string;
  /** Whether an owner IM identity has been paired to talk with the assistant. */
  ownerPaired?: boolean;
  /** Active one-time pairing code shown only while awaiting owner DM verification. */
  pairingCode?: string;
  /** Live bidirectional transport status populated by the relay bridge. */
  liveState?: AssistantConnectorLiveState;
  /** Safe diagnostic summary when live transport fails or needs action. */
  liveError?: string;
  /** Timestamp (ms) of the last inbound user message received over this channel. */
  lastInboundAt?: number;
  /** Timestamp (ms) of the last outbound assistant reply sent over this channel. */
  lastOutboundAt?: number;
}

export interface SideAssistantAuditEntry {
  id: string;
  ts: number;
  sourceKind: string;
  skippedReason?: string;
  modelUsed?: string;
  summary: string;
  memoryOps: Array<{ op: string; title: string; nodeId?: string; evidence?: string }>;
  calendarOps: Array<{ op: string; title: string; taskId?: string; dueLabel?: string; evidence?: string }>;
  wokeMain?: { topic: string; reason: string; urgency: string } | null;
  rejectedOps?: Array<{ kind: string; reason: string }>;
}
