import type { AssistantItemAttachment } from "./assistantAttachments.ts";
export {
  ASSISTANT_ATTACHMENT_LIMITS,
  type AssistantAttachmentMime,
  ASSISTANT_ATTACHMENTS_PREFIX,
  type AssistantItemAttachment,
  type AssistantImageUploadInput,
} from "./assistantAttachments.ts";

import type { NoticeCompletionEvidence } from "./noticeCompletion.ts";
import type {
  AssistantCollapsibleDetail,
  AssistantInlineAction,
  AssistantInlineAnchor,
  AssistantOrigin,
  AssistantReachoutChannel,
  AssistantTriageTier,
  NoticePresentation,
} from "./assistantTriage.ts";
import type { AssistantAction } from "./assistantActionTypes.ts";
import type { Reminder } from "./assistantWorkspace.ts";
import type { AssistantSettings } from "./assistantConfiguration.ts";

export type NoticeKind = "blocked" | "done" | "reminder";

/** Something worth telling the person without being asked. */
export interface Notice extends NoticeCompletionEvidence {
  /** The instance and turn that triggered this notification. */
  targetIdentity?: string;
  id: string;
  kind: NoticeKind;
  /** Short headline, e.g. 迁移脚本 · 跑完了. Also the phone notification title. */
  title: string;
  /** The one sentence the assistant says about it. Also the phone notification text. */
  body: string;
  /** What the assistant found when it looked: ok = done, running = main turn ended while background build/subtask continues, progress = milestone done or earlier context truncated with clean step, decide = waiting for the person, paused = quota/network/external wait, stopped = stopped without clear result, failed = genuine error/failure. */
  verdict?: NoticeVerdict;
  /** A few more lines for the chat (plain text or simple markdown); never read aloud. */
  details?: string;
  agent?: string;
  /** Calendar task id when this notice came from a scheduled calendar task trigger. */
  taskId?: string;
  /** Wave 2 rendering hint: `inline_prose` renders natural prose + status dot + clickable inline anchors instead of a heavy card. */
  presentation?: NoticePresentation;
  /** Autonomous-first 3-tier triage classification (0 = autonomous silent, 1 = routine sync, 2 = urgent human-needed). */
  triageTier?: AssistantTriageTier;
  /** True for Tier 2 urgent notifications requiring immediate high-priority phone push + multi-channel reachout. */
  urgent?: boolean;
  /** First-class origin metadata (channel, chatType, sender, space, threadId, urgencySignals). */
  origin?: AssistantOrigin;
  /** Clickable inline source/task anchors embedded directly inside the natural-prose notice. */
  anchors?: AssistantInlineAnchor[];
  /** Optional 1-line collapsible detail rows for multi-task or diagnostic summaries. */
  collapsibleDetails?: AssistantCollapsibleDetail[];
  /** Lightweight action buttons attached ONLY when genuine human action or ack is required. */
  actions?: AssistantInlineAction[];
  /** Deterministic deduplication key enforced by the Single Outbound Gateway. */
  dedupKey?: string;
  /** Incident identifier for cross-channel Ack-Stop tracking. */
  incidentKey?: string;
  /** True once the owner has acknowledged or replied on any channel (Ack-Stop). */
  acknowledged?: boolean;
  /** Epoch ms when the incident was acknowledged. */
  acknowledgedAt?: number;
  /** Channel or actor label that acknowledged the incident. */
  acknowledgedBy?: string;
  /** Channels through which this notice was delivered by the Single Outbound Gateway. */
  deliveredChannels?: AssistantReachoutChannel[];
  ts: number;
}

export type NoticeVerdict = "ok" | "running" | "progress" | "decide" | "paused" | "stopped" | "failed";

export interface AssistantTraceStep {
  id: string;
  title: string;
  kind?: string;
  status: "running" | "done" | "error";
  detail?: string;
  /** Full reasoning text for inline chronological thinking segments (`kind === "thinking"`). */
  content?: string;
  startedAt?: number;
  durationMs?: number;
}

export type AcpPromptStreamEvent =
  | { kind: "reasoning"; delta: string }
  | { kind: "delta"; delta: string }
  | { kind: "tool"; toolCallId: string; title?: string; toolKind?: string; status?: string; detail?: string; toolName?: string }
  | { kind: "status"; phase: string; detail?: string };

export const ASSISTANT_CLIENT_KINDS = ["desktop", "mobile", "harmony", "web"] as const;
export type AssistantClientKind = (typeof ASSISTANT_CLIENT_KINDS)[number];

export const ASSISTANT_VIEWER_PLATFORMS = [
  "macos",
  "windows",
  "linux",
  "ios",
  "android",
  "harmony",
  "web",
  "unknown",
] as const;
export type AssistantViewerPlatform = (typeof ASSISTANT_VIEWER_PLATFORMS)[number];

/** Bounded lengths for sanitized assistant sender-device metadata fields. */
export const ASSISTANT_SOURCE_DEVICE_LIMITS = {
  maxDeviceIdChars: 128,
  maxDeviceNameChars: 120,
  maxPlatformChars: 32,
} as const;

/** Verified sender-device metadata attached to user assistant turns (kept strictly outside visible `item.text`). */
export interface AssistantSourceDevice {
  /** Authenticated Relay viewer/client device id (verified by Relay from auth token). */
  viewerDeviceId?: string;
  /** Authenticated viewer/client display name (verified by Relay). */
  viewerDeviceName?: string;
  /** Client platform: macos | windows | linux | ios | android | harmony | web | unknown. */
  viewerPlatform?: string;
  /** Client form factor: desktop | mobile | harmony | web. */
  clientKind?: AssistantClientKind;
  /** Local computer host device id running on the same machine as the desktop client (verified against Relay host list). */
  localHostId?: string;
  /** Verified display name of that local computer host (resolved by Relay from live device registry). */
  localHostName?: string;
  /** Whether that local computer host is currently online in Relay. */
  localHostOnline?: boolean;
}

/** Lightweight client-supplied sender hint; Relay always verifies viewer identity and localHostId server-side. */
export interface AssistantSourceDeviceHint {
  clientKind?: AssistantClientKind;
  viewerPlatform?: string;
  localHostId?: string;
}

const ASSISTANT_CLIENT_KIND_SET = new Set<string>(ASSISTANT_CLIENT_KINDS);
const SOURCE_DEVICE_CONTROL_RE = /[\u0000-\u001f\u007f]+/g;

function sanitizeSourceDeviceField(raw: unknown, maxChars: number): string | undefined {
  if (typeof raw !== "string") return undefined;
  const cleaned = raw.replace(SOURCE_DEVICE_CONTROL_RE, " ").replace(/\s+/g, " ").trim();
  if (!cleaned) return undefined;
  return cleaned.slice(0, maxChars);
}

function sanitizeSourceDevicePromptToken(raw: string | undefined, maxChars: number): string {
  if (!raw) return "";
  return raw
    .replace(SOURCE_DEVICE_CONTROL_RE, " ")
    .replace(/\s+/g, " ")
    .replace(/"/g, "'")
    .replace(/\[/g, "（")
    .replace(/\]/g, "）")
    .trim()
    .slice(0, maxChars);
}

/** Normalizes raw client or OS platform tags (`darwin`, `h5-macos`, `openharmony`, `win32`, etc.) into a canonical viewerPlatform. */
export function normalizeAssistantViewerPlatform(raw: unknown): AssistantViewerPlatform | undefined {
  const s = sanitizeSourceDeviceField(raw, ASSISTANT_SOURCE_DEVICE_LIMITS.maxPlatformChars)?.toLowerCase();
  if (!s) return undefined;
  const stripped = s.startsWith("h5-") ? s.slice(3) : s;
  if (stripped === "darwin" || stripped === "macos" || stripped === "mac") return "macos";
  if (stripped === "win32" || stripped === "windows" || stripped === "win") return "windows";
  if (stripped === "linux") return "linux";
  if (stripped === "ios" || stripped === "ipados") return "ios";
  if (stripped === "android") return "android";
  if (stripped === "openharmony" || stripped === "harmony" || stripped === "harmonyos") return "harmony";
  if (stripped === "web") return "web";
  if (stripped === "unknown") return "unknown";
  return "unknown";
}

/** Infers client form factor (`desktop | mobile | harmony | web`) from a Relay-registered Device platform string. */
export function inferAssistantClientKindFromPlatform(raw: unknown): AssistantClientKind | undefined {
  const s = sanitizeSourceDeviceField(raw, ASSISTANT_SOURCE_DEVICE_LIMITS.maxPlatformChars)?.toLowerCase();
  if (!s) return undefined;
  if (s.startsWith("h5-") || s === "web") return "web";
  if (s === "openharmony" || s === "harmony" || s === "harmonyos") return "harmony";
  if (s === "ios" || s === "ipados" || s === "android") return "mobile";
  if (s === "darwin" || s === "macos" || s === "mac" || s === "windows" || s === "win32" || s === "win" || s === "linux") {
    return "desktop";
  }
  return undefined;
}

/** Extracts ONLY safe client-hint fields (`clientKind`, `viewerPlatform`, `localHostId`), stripping any spoofed authority fields. */
export function sanitizeAssistantSourceDeviceHint(raw: unknown): AssistantSourceDeviceHint | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  const rawKind = typeof rec.clientKind === "string" ? rec.clientKind.trim().toLowerCase() : "";
  const clientKind = ASSISTANT_CLIENT_KIND_SET.has(rawKind) ? (rawKind as AssistantClientKind) : undefined;
  const viewerPlatform = normalizeAssistantViewerPlatform(rec.viewerPlatform);
  const localHostId = sanitizeSourceDeviceField(rec.localHostId, ASSISTANT_SOURCE_DEVICE_LIMITS.maxDeviceIdChars);
  if (!clientKind && !viewerPlatform && !localHostId) return undefined;
  return {
    ...(clientKind ? { clientKind } : {}),
    ...(viewerPlatform ? { viewerPlatform } : {}),
    ...(localHostId ? { localHostId } : {}),
  };
}

const ASSISTANT_CLIENT_KIND_ZH: Record<AssistantClientKind, string> = {
  desktop: "桌面端",
  mobile: "手机端",
  harmony: "鸿蒙端",
  web: "网页端",
};

/**
 * Formats verified `AssistantSourceDevice` metadata as a single concise, high-signal context line
 * for model/ACP prompt injection (never stored in visible `AssistantItem.text`).
 */
export function formatAssistantSourceDeviceContext(source: AssistantSourceDevice | undefined | null): string {
  if (!source) return "";
  const viewerName = sanitizeSourceDevicePromptToken(
    source.viewerDeviceName || source.viewerDeviceId,
    ASSISTANT_SOURCE_DEVICE_LIMITS.maxDeviceNameChars,
  );
  const viewerPlatform = normalizeAssistantViewerPlatform(source.viewerPlatform) ?? "unknown";
  const localHostId = sanitizeSourceDevicePromptToken(source.localHostId, ASSISTANT_SOURCE_DEVICE_LIMITS.maxDeviceIdChars);
  const localHostName = sanitizeSourceDevicePromptToken(
    source.localHostName || source.localHostId,
    ASSISTANT_SOURCE_DEVICE_LIMITS.maxDeviceNameChars,
  );
  if (!viewerName && !localHostId && !source.clientKind) return "";

  const effectiveKind: AssistantClientKind | undefined =
    source.clientKind ?? (localHostId ? "desktop" : inferAssistantClientKindFromPlatform(source.viewerPlatform));
  const kindLabel = effectiveKind ? ASSISTANT_CLIENT_KIND_ZH[effectiveKind] : "客户端";
  const viewerLabel = viewerName || "未知设备";

  if (localHostId) {
    const statusLabel = source.localHostOnline === false ? "离线" : "在线";
    return `[当前消息发送设备：${kindLabel} · viewer="${viewerLabel}"（${viewerPlatform}），所在本机电脑 hostId="${localHostId}"（名称="${localHostName}"，状态=${statusLabel}）。用户说「我目前正在用的电脑 / 本机 / 这台电脑」即指此 hostId]`;
  }
  if (effectiveKind === "desktop") {
    return `[当前消息发送设备：桌面端 · viewer="${viewerLabel}"（${viewerPlatform}），未绑定本机电脑主机]`;
  }
  return `[当前消息发送设备：${kindLabel} · viewer="${viewerLabel}"（${viewerPlatform}），非电脑主机]`;
}

export interface AssistantItem {
  id: string;
  ts: number;
  role: "user" | "assistant" | "notice";
  text: string;
  clientMessageId?: string; // Stable client-generated idempotency & reconciliation ID
  /** How it was said; voice items come from the live call transcript. */
  via?: "text" | "voice";
  /** Structured multimodal attachments (images/files) stored on Relay disk and served via authenticated REST. */
  attachments?: AssistantItemAttachment[];
  /** Verified sender-device metadata recorded by Relay for user turns (never injected into visible `text`). */
  sourceDevice?: AssistantSourceDevice;
  /** First-class channel origin metadata for cross-channel bidirectional timeline mirroring. */
  origin?: AssistantOrigin;
  /** Autonomous-first triage tier associated with this item when applicable. */
  triageTier?: AssistantTriageTier;
  /** Clickable inline source/task anchors embedded inside natural-prose assistant replies. */
  anchors?: AssistantInlineAnchor[];
  /** Optional collapsible detail rows for multi-task inline-prose replies. */
  collapsibleDetails?: AssistantCollapsibleDetail[];
  /** Lightweight action buttons attached ONLY when genuine human action or ack is required. */
  actions?: AssistantInlineAction[];
  /** Optional incident key linking an ordinary assistant item to Ack-Stop state synchronization. */
  incidentKey?: string;
  /** True once the owner has acknowledged this item's incident via Ack-Stop. */
  acknowledged?: boolean;
  /** Epoch ms when Ack-Stop was recorded on this item. */
  acknowledgedAt?: number;
  /** Human-readable channel/actor label that acknowledged this item. */
  acknowledgedBy?: string;
  /** What the assistant looked at or did for this answer, one short label each. */
  steps?: string[];
  /** Live or settled model thinking / reasoning trace for expandable inspection. */
  thinking?: string;
  /** True while thinking chunks are actively arriving before final answer tokens complete. */
  thinkingStreaming?: boolean;
  /** Structured per-step execution trace with live running/done/error status. */
  traceSteps?: AssistantTraceStep[];
  /** True while this assistant turn is still actively streaming or executing tools. */
  streaming?: boolean;
  stopped?: boolean;
  stopReason?: import("./assistantWorkspace.ts").AssistantStopReason;
  action?: AssistantAction;
  connectorSetupCard?: import("./connectorSetup.ts").ConnectorSetupCardPayload;
  setupCard?: import("./pluginSetup.ts").PluginSetupCard;
  notice?: Notice;
  error?: boolean;
}
export type AssistantMessage = AssistantItem;

export interface AssistantState {
  items: AssistantItem[];
  /** True while the assistant is working on an answer. */
  busy: boolean;
  /** Whether the relay has a text model configured. */
  ready: boolean;
  /** Whether live voice (MOSS-Live) is configured on the relay. */
  voice: boolean;
  model?: string;
  reminders: Reminder[];
  settings?: AssistantSettings; // Older relays leave it out: they always ask first.
  sendCapabilities?: import("./assistantSendContracts.ts").AssistantSendCapabilities;
  /** Lightweight cloud memory mesh counts for quick badges in Personal Assistant UI. */
  memorySummary?: {
    totalNodes: number;
    totalEdges: number;
    hotCount: number;
    pinnedCount: number;
    revision: number;
  };
}
