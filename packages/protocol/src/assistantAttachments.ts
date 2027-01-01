/**
 * Multimodal attachment bounds for Personal Assistant messages (`POST /v1/assistant/messages`
 * and authenticated `GET /v1/assistant/attachments/:id`).
 *
 * Rationale:
 * - `maxImages` (6) aligns with `PUT_LIMITS.files` while covering 4-image ACP turns plus
 *   multi-screenshot cloud turns without overflowing WS or vision budgets.
 * - `maxImageBytes` (5 MiB) aligns with `PUT_LIMITS.fileBytes` and stays below upstream
 *   vision payload ceilings across Anthropic, OpenAI, and Gemini.
 * - `maxTotalBytes` (12 MiB) bounds total decoded attachment disk usage per turn.
 * - `maxRequestBodyBytes` (18 MiB) covers ~12 MiB decoded images after 4/3 base64 expansion
 *   plus message text and JSON envelope overhead.
 * - `allowedImageMimes` strictly permits safe raster formats and excludes scriptable types
 *   such as `image/svg+xml` and `text/html`.
 */
export const ASSISTANT_ATTACHMENT_LIMITS = {
  maxImages: 6,
  maxImageBytes: 5 * 1024 * 1024,
  maxTotalBytes: 12 * 1024 * 1024,
  maxRequestBodyBytes: 18 * 1024 * 1024,
  maxNameChars: 160,
  allowedImageMimes: ["image/png", "image/jpeg", "image/webp", "image/gif"] as const,
} as const;

export type AssistantAttachmentMime = (typeof ASSISTANT_ATTACHMENT_LIMITS.allowedImageMimes)[number];

/** Relative REST prefix for authenticated Personal Assistant attachment downloads. */
export const ASSISTANT_ATTACHMENTS_PREFIX = "/v1/assistant/attachments";

/** Persisted & wire-visible attachment metadata on an `AssistantItem` (never carries raw multi-MB base64 in SQLite/WS). */
export interface AssistantItemAttachment {
  /** Opaque random attachment ID (URL-safe; maps to a controlled random filename on Relay disk). */
  id: string;
  kind: "image" | "file" | "sticker" | "video" | "audio" | "svg";
  /** Sanitized display basename (no path separators or traversal sequences). */
  name: string;
  mime: string;
  /** Decoded byte length on Relay disk. */
  size: number;
  width?: number;
  height?: number;
  /** Optional audio/video playback duration in seconds. */
  durationSec?: number;
  /** Optional human-readable caption (e.g. sticker caption or media title). */
  caption?: string;
  /** Optional searchable tags (e.g. sticker emotion / style tags). */
  tags?: string[];
  /** Optional originating SDK plugin ID (e.g. `image-gen`, `sticker-studio`, `video-gen`). */
  pluginId?: string;
  /** Relative authenticated Relay fetch URL (e.g. `/v1/assistant/attachments/<id>` or `/v1/assistant/media/<id>`). */
  url?: string;
  /** Ephemeral client-side preview URL for optimistic/mock rendering (never stored by Relay). */
  previewUrl?: string;
}

/** Structured image upload item sent inside `POST /v1/assistant/messages`. */
export interface AssistantImageUploadInput {
  name: string;
  mime: string;
  /** Raw base64 bytes (or `data:<mime>;base64,<payload>` data URI normalized by Relay). */
  data: string;
  width?: number;
  height?: number;
}
