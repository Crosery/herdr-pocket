/**
 * Mandatory iframe sandbox token for interactive micro-widgets.
 * Deliberately excludes `allow-same-origin`, `allow-top-navigation`, `allow-popups`, and `allow-forms`
 * so untrusted widget scripts execute in an opaque `"null"` origin and cannot touch host storage/DOM.
 */
export const CHAT_DELIVERABLE_WIDGET_SANDBOX = "allow-scripts" as const;

/** PostMessage namespace shared between host frame and sandboxed widget bootstrap. */
export const CHAT_DELIVERABLE_BRIDGE_NAMESPACE = "atmamis.deliverable.widget.v1" as const;

/** Protocol bounds preventing transcript bloat, runaway iframe heights, or unbounded whitelist growth. */
export const CHAT_DELIVERABLE_LIMITS = {
  /** Maximum characters for a deliverable title. */
  maxTitleChars: 160,
  /** Maximum characters for a photo caption or card summary. */
  maxCaptionChars: 400,
  /** Maximum UTF-8 bytes allowed for an inline interactive widget HTML/SVG fragment. */
  maxCardHtmlBytes: 256 * 1024,
  /** Maximum byte size served for a whitelisted deliverable file/photo (256 MiB). */
  maxFileSizeBytes: 256 * 1024 * 1024,
  /** Default rendered height (px) before the first `ResizeObserver` measurement arrives. */
  defaultWidgetHeightPx: 220,
  /** Minimum rendered iframe height (px) so controls remain legible. */
  minWidgetHeightPx: 72,
  /** Hard upper height cap (px) preventing malicious/buggy widgets from stretching the timeline infinitely. */
  maxWidgetHeightPx: 960,
  /** Maximum deliverables retained per session whitelist. */
  maxSessionDeliverables: 200,
  /** Maximum total whitelist records kept across all sessions in memory/disk. */
  maxGlobalDeliverables: 2000,
  /** Maximum characters forwarded by `pocketSendPrompt` to the agent prompt input. */
  maxPromptBridgeChars: 4000,
  /** Random bytes for opaque base64url deliverable access tokens (192-bit entropy). */
  tokenBytes: 24,
} as const;

/** Clamps a widget height hint or ResizeObserver measurement into safe protocol bounds. */
export function clampWidgetHeightPx(raw: unknown, fallback: number = CHAT_DELIVERABLE_LIMITS.defaultWidgetHeightPx): number {
  const n = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(
    CHAT_DELIVERABLE_LIMITS.maxWidgetHeightPx,
    Math.max(CHAT_DELIVERABLE_LIMITS.minWidgetHeightPx, Math.round(n)),
  );
}
