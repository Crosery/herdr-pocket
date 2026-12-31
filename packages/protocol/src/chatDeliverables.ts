/**
 * Chat inline interactive micro-widgets and cross-platform file/photo deliverables.
 *
 * Shared contract across hostd, desktop/H5, and mobile:
 * - Discriminated union `ChatDeliverableItem` (`file` | `photo` | `card`)
 * - Sensitive path blocking & display path sanitization (single source of truth)
 * - Session whitelist verification & lightweight `ConvEvent` metadata envelope
 * - Re-exports widget sandbox/theme/bridge helpers from `./chatDeliverableWidget.ts`
 */

import type { ConvEvent } from "./index.ts";

/** Current wire schema version for chat deliverables. */
export const CHAT_DELIVERABLE_SCHEMA_VERSION = 1 as const;

/** System `ConvEvent` subtype identifying a structured chat deliverable record. */
export const CHAT_DELIVERABLE_EVENT_SUBTYPE = "deliverable" as const;

/** Envelope discriminator written into lightweight deliverable `ConvEvent.text`. */
export const CHAT_DELIVERABLE_ENVELOPE_TYPE = "chat_deliverable" as const;

/** Hostd direct HTTP route prefix for session-whitelisted deliverable static reads. */
export const CHAT_DELIVERABLE_HTTP_PREFIX = "/v1/deliverables" as const;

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

export interface ChatDeliverableBase {
  readonly id: string;
  readonly version: typeof CHAT_DELIVERABLE_SCHEMA_VERSION;
  readonly sessionKey: string;
  readonly createdAt: number;
  /** Opaque capability token bound to `(sessionKey, canonicalRealPath)` on hostd. */
  readonly token: string;
}

export interface ChatDeliverableFileItem extends ChatDeliverableBase {
  readonly kind: "file";
  /** Sanitized display path (workspace-relative or `~`-shortened; never leaks sensitive directories). */
  readonly path: string;
  readonly fileName: string;
  readonly mime: string;
  readonly sizeBytes: number;
  readonly title?: string;
  readonly sha256?: string;
}

export interface ChatDeliverablePhotoItem extends ChatDeliverableBase {
  readonly kind: "photo";
  readonly path: string;
  readonly fileName: string;
  readonly mime: string;
  readonly sizeBytes: number;
  readonly width?: number;
  readonly height?: number;
  readonly caption?: string;
  readonly alt?: string;
}

export interface ChatDeliverableCardItem extends ChatDeliverableBase {
  readonly kind: "card";
  readonly title: string;
  /** Lightweight interactive HTML/SVG snippet rendered inside a sandboxed iframe/WebView. */
  readonly html: string;
  /** Initial height hint in CSS pixels, clamped to `[minWidgetHeightPx, maxWidgetHeightPx]`. */
  readonly heightHintPx?: number;
  /** Whether the widget is allowed to forward redacted prompts via `window.pocketSendPrompt`. */
  readonly allowPromptBridge: boolean;
  readonly summary?: string;
  readonly sourcePath?: string;
}

/** Discriminated union of all structured chat deliverable cards. */
export type ChatDeliverableItem =
  | ChatDeliverableFileItem
  | ChatDeliverablePhotoItem
  | ChatDeliverableCardItem;

export type ChatDeliverableKind = ChatDeliverableItem["kind"];

export interface ChatDeliverableEnvelope {
  readonly type: typeof CHAT_DELIVERABLE_ENVELOPE_TYPE;
  readonly version: typeof CHAT_DELIVERABLE_SCHEMA_VERSION;
  readonly item: ChatDeliverableItem;
}

// ---------------------------------------------------------------------------
// Sensitive path blocking & display path sanitization
// ---------------------------------------------------------------------------

export type SensitivePathReason =
  | "empty_path"
  | "null_byte"
  | "url_scheme"
  | "path_traversal"
  | "sensitive_directory"
  | "sensitive_system_path"
  | "sensitive_file";

export type SensitivePathCheckResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: SensitivePathReason; readonly matchedRule: string };

const DELIVERABLE_TOKEN_RE = /^[A-Za-z0-9_-]{16,128}$/;
const URL_SCHEME_RE = /^[a-z][a-z0-9+.-]*:\/\//i;
const WINDOWS_DRIVE_RE = /^[A-Za-z]:\//;

/** Directory segment names that store private keys, cloud credentials, or app secrets. */
const SENSITIVE_DIR_SEGMENTS = new Set([
  ".ssh",
  ".gnupg",
  ".gpg",
  ".aws",
  ".azure",
  ".kube",
  ".docker",
  ".password-store",
  ".gcloud",
  ".terraform.d",
  "keychains",
  "keychain",
]);

/** Multi-segment sensitive directory suffixes (matched on normalized lowercase forward-slash paths). */
const SENSITIVE_DIR_SUFFIX_PATTERNS: ReadonlyArray<{ readonly label: string; readonly re: RegExp }> = [
  { label: "library/keychains", re: /(?:^|\/)library\/keychains(?:\/|$)/i },
  { label: ".config/gcloud", re: /(?:^|\/)\.config\/gcloud(?:\/|$)/i },
  { label: ".config/gh", re: /(?:^|\/)\.config\/gh(?:\/|$)/i },
  { label: ".config/atmamis", re: /(?:^|\/)\.config\/atmamis(?:\/|$)/i },
  { label: ".config/herdr-pocket", re: /(?:^|\/)\.config\/herdr-pocket(?:\/|$)/i },
  { label: "appdata/atmamis", re: /(?:^|\/)appdata\/(?:roaming|local)\/(?:atmamis|herdr-pocket)(?:\/|$)/i },
];

/** Sensitive OS system files/trees that must never be delivered. */
const SENSITIVE_SYSTEM_PATTERNS: ReadonlyArray<{ readonly label: string; readonly re: RegExp }> = [
  { label: "/etc/shadow", re: /^\/(?:private\/)?etc\/(?:g?shadow|master\.passwd|sudoers(?:\.d)?|passwd)(?:\/|$)/i },
  { label: "/proc", re: /^\/(?:proc|sys)\//i },
  { label: "windows-sam", re: /^[a-z]:\/windows\/system32\/config\/(?:sam|security|system)(?:\/|$)/i },
];

/** Basename patterns for credential files, private keys, keystores, and secret env files. */
const SENSITIVE_FILE_PATTERNS: ReadonlyArray<{ readonly label: string; readonly re: RegExp }> = [
  { label: ".env", re: /^\.env(?:\.(?!example$|sample$|template$|dist$).+)?$/i },
  { label: "ssh-private-key", re: /^id_(?:rsa|dsa|ecdsa|ed25519)(?:\..+)?$/i },
  { label: "ssh-auth-file", re: /^(?:authorized_keys|known_hosts|ssh_host_.*_key(?:\.pub)?)$/i },
  { label: "rc-credentials", re: /^(?:\.netrc|\.pgpass|\.git-credentials|\.npmrc|\.pypirc|\.htpasswd|\.dockercfg)$/i },
  { label: "credential-bundle", re: /^(?:credentials(?:\.[a-z0-9_-]+)?|secrets?\.(?:json|ya?ml|toml|env|txt)|service[-_]?account[^/]*\.json|master\.key|db\.key|.*\.db\.key)$/i },
  { label: "key-material-ext", re: /\.(?:pem|key|p12|pfx|keystore|jks|kdbx|keychain|keychain-db|ovpn|ppk)$/i },
  { label: "browser-secret-db", re: /^(?:login data|cookies\.sqlite|key4\.db|logins\.json)$/i },
];

function normalizePathForCheck(inputPath: string): string {
  return inputPath.trim().replace(/\\/g, "/").replace(/\/+/g, "/");
}

/**
 * Evaluates whether a path targets a sensitive credential/system location.
 * Intended to be run on BOTH raw caller paths and `fs.realpath`-resolved paths to defeat symlink escape.
 */
export function checkSensitiveDeliverablePath(inputPath: string): SensitivePathCheckResult {
  if (typeof inputPath !== "string" || !inputPath.trim()) {
    return { ok: false, reason: "empty_path", matchedRule: "empty" };
  }
  if (inputPath.includes("\0")) {
    return { ok: false, reason: "null_byte", matchedRule: "nul" };
  }
  const rawTrimmed = inputPath.trim();
  if (URL_SCHEME_RE.test(rawTrimmed) || /^(?:file|javascript|data|vbscript):/i.test(rawTrimmed)) {
    return { ok: false, reason: "url_scheme", matchedRule: "url_scheme" };
  }
  const normalized = normalizePathForCheck(rawTrimmed);

  const trimmed = normalized.length > 1 ? normalized.replace(/\/+$/, "") : normalized;
  const rawSegments = trimmed.split("/").filter(Boolean);
  for (const seg of rawSegments) {
    if (seg === "..") {
      return { ok: false, reason: "path_traversal", matchedRule: ".." };
    }
  }

  for (const rule of SENSITIVE_SYSTEM_PATTERNS) {
    if (rule.re.test(trimmed)) {
      return { ok: false, reason: "sensitive_system_path", matchedRule: rule.label };
    }
  }

  for (const rule of SENSITIVE_DIR_SUFFIX_PATTERNS) {
    if (rule.re.test(trimmed)) {
      return { ok: false, reason: "sensitive_directory", matchedRule: rule.label };
    }
  }

  for (let i = 0; i < rawSegments.length; i++) {
    const lower = rawSegments[i]!.toLowerCase();
    if (SENSITIVE_DIR_SEGMENTS.has(lower)) {
      return { ok: false, reason: "sensitive_directory", matchedRule: lower };
    }
  }

  const base = rawSegments[rawSegments.length - 1] ?? "";
  if (base) {
    for (const rule of SENSITIVE_FILE_PATTERNS) {
      if (rule.re.test(base)) {
        return { ok: false, reason: "sensitive_file", matchedRule: rule.label };
      }
    }
  }

  return { ok: true };
}

/** Convenience boolean wrapper around `checkSensitiveDeliverablePath`. */
export function isSensitiveDeliverablePath(inputPath: string): boolean {
  return !checkSensitiveDeliverablePath(inputPath).ok;
}

/**
 * Produces a compact, user-friendly display path stripped of control characters.
 * Shortens workspace-contained paths to workspace-relative form and home-contained paths to `~/...`.
 */
export function sanitizeDeliverableDisplayPath(
  rawPath: string,
  opts?: { readonly cwd?: string; readonly homeDir?: string },
): string {
  const cleaned = rawPath.replace(/[\u0000-\u001f\u007f]/g, "").trim();
  const norm = normalizePathForCheck(cleaned);
  const stripTrailing = (p: string) => (p.length > 1 && !WINDOWS_DRIVE_RE.test(p) ? p.replace(/\/+$/, "") : p);
  const normTarget = stripTrailing(norm);

  if (opts?.cwd) {
    const normCwd = stripTrailing(normalizePathForCheck(opts.cwd));
    if (normCwd && (normTarget === normCwd || normTarget.startsWith(`${normCwd}/`))) {
      const rel = normTarget.slice(normCwd.length).replace(/^\/+/, "");
      if (rel) return rel;
    }
  }
  if (opts?.homeDir) {
    const normHome = stripTrailing(normalizePathForCheck(opts.homeDir));
    if (normHome && (normTarget === normHome || normTarget.startsWith(`${normHome}/`))) {
      const rel = normTarget.slice(normHome.length).replace(/^\/+/, "");
      return rel ? `~/${rel}` : "~";
    }
  }
  return normTarget;
}

/** Validates whether an opaque capability token satisfies the deliverable token format. */
export function isValidDeliverableToken(token: unknown): token is string {
  return typeof token === "string" && DELIVERABLE_TOKEN_RE.test(token);
}

/** Verifies that a read request matches a session-scoped whitelist entry. */
export function isDeliverableWhitelisted(
  entry: { readonly sessionKey: string; readonly token: string; readonly realPath?: string } | undefined,
  request: { readonly sessionKey: string; readonly token: string },
): boolean {
  if (!entry) return false;
  if (!request.sessionKey.trim() || !isValidDeliverableToken(request.token)) return false;
  if (entry.sessionKey !== request.sessionKey || entry.token !== request.token) return false;
  if (entry.realPath !== undefined && isSensitiveDeliverablePath(entry.realPath)) return false;
  return true;
}

const DELIVERABLE_MIME_BY_EXT: Readonly<Record<string, string>> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  bmp: "image/bmp",
  avif: "image/avif",
  svg: "image/svg+xml",
  pdf: "application/pdf",
  txt: "text/plain; charset=utf-8",
  md: "text/markdown; charset=utf-8",
  json: "application/json; charset=utf-8",
  csv: "text/csv; charset=utf-8",
  html: "text/html; charset=utf-8",
  htm: "text/html; charset=utf-8",
  xml: "application/xml; charset=utf-8",
  yaml: "application/yaml; charset=utf-8",
  yml: "application/yaml; charset=utf-8",
  zip: "application/zip",
  gz: "application/gzip",
  tar: "application/x-tar",
  mp4: "video/mp4",
  webm: "video/webm",
  mov: "video/quicktime",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  m4a: "audio/mp4",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};

/** Infers a safe MIME type for a file or photo deliverable based on its filename extension. */
export function inferDeliverableMime(filePath: string, kind: "file" | "photo"): string {
  const clean = filePath.trim().split(/[?#]/)[0] ?? "";
  const dot = clean.lastIndexOf(".");
  const ext = dot >= 0 ? clean.slice(dot + 1).toLowerCase() : "";
  const mapped = ext ? DELIVERABLE_MIME_BY_EXT[ext] : undefined;
  if (kind === "photo") {
    return mapped && mapped.startsWith("image/") ? mapped : "application/octet-stream";
  }
  return mapped ?? "application/octet-stream";
}

/** Clamps a widget height hint or ResizeObserver measurement into safe protocol bounds. */
export function clampWidgetHeightPx(raw: unknown, fallback: number = CHAT_DELIVERABLE_LIMITS.defaultWidgetHeightPx): number {
  const n = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(
    CHAT_DELIVERABLE_LIMITS.maxWidgetHeightPx,
    Math.max(CHAT_DELIVERABLE_LIMITS.minWidgetHeightPx, Math.round(n)),
  );
}

/** Builds a clean single-line display summary for a deliverable item (no emoji). */
export function formatDeliverableSummary(item: ChatDeliverableItem): string {
  switch (item.kind) {
    case "file":
      return `已交付文件：${item.title?.trim() || item.fileName}`;
    case "photo":
      return `已交付图片：${item.caption?.trim() || item.fileName}`;
    case "card":
      return `交互微组件：${item.title}`;
  }
}

/** Builds the direct hostd static-read URL for a whitelisted file/photo deliverable. */
export function buildDeliverableHttpUrl(
  baseUrl: string,
  item: Pick<ChatDeliverableFileItem | ChatDeliverablePhotoItem, "token" | "sessionKey">,
  opts?: { readonly download?: boolean },
): string {
  const trimmedBase = baseUrl.trim().replace(/\/+$/, "");
  const query = new URLSearchParams({ session: item.sessionKey });
  if (opts?.download) query.set("download", "1");
  return `${trimmedBase}${CHAT_DELIVERABLE_HTTP_PREFIX}/file/${encodeURIComponent(item.token)}?${query.toString()}`;
}

/** Serializes a deliverable item into a compact JSON string for lightweight `ConvEvent.text`. */
export function encodeChatDeliverableEventText(item: ChatDeliverableItem): string {
  const envelope: ChatDeliverableEnvelope = {
    type: CHAT_DELIVERABLE_ENVELOPE_TYPE,
    version: CHAT_DELIVERABLE_SCHEMA_VERSION,
    item,
  };
  return JSON.stringify(envelope);
}

function clipText(value: unknown, maxLen: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "").trim();
  if (!trimmed) return undefined;
  return trimmed.length > maxLen ? trimmed.slice(0, maxLen) : trimmed;
}

/** Runtime validator for a `ChatDeliverableItem` parsed from transcript or IPC. */
export function validateChatDeliverableItem(raw: unknown): ChatDeliverableItem | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  if (o.version !== CHAT_DELIVERABLE_SCHEMA_VERSION) return null;
  const id = clipText(o.id, 128);
  const sessionKey = clipText(o.sessionKey, 256);
  const token = o.token;
  const createdAt = typeof o.createdAt === "number" && Number.isFinite(o.createdAt) ? o.createdAt : 0;
  if (!id || !sessionKey || !isValidDeliverableToken(token)) return null;

  if (o.kind === "file") {
    const path = clipText(o.path, 1024);
    const fileName = clipText(o.fileName, 256);
    const mime = clipText(o.mime, 128);
    const sizeBytes = typeof o.sizeBytes === "number" && Number.isFinite(o.sizeBytes) && o.sizeBytes >= 0 ? Math.round(o.sizeBytes) : -1;
    if (!path || !fileName || !mime || sizeBytes < 0 || sizeBytes > CHAT_DELIVERABLE_LIMITS.maxFileSizeBytes) return null;
    if (isSensitiveDeliverablePath(path) || isSensitiveDeliverablePath(fileName)) return null;
    const title = clipText(o.title, CHAT_DELIVERABLE_LIMITS.maxTitleChars);
    const sha256 = typeof o.sha256 === "string" && /^[a-f0-9]{64}$/i.test(o.sha256) ? o.sha256.toLowerCase() : undefined;
    return {
      kind: "file",
      id,
      version: CHAT_DELIVERABLE_SCHEMA_VERSION,
      sessionKey,
      createdAt,
      token,
      path,
      fileName,
      mime,
      sizeBytes,
      ...(title ? { title } : {}),
      ...(sha256 ? { sha256 } : {}),
    };
  }

  if (o.kind === "photo") {
    const path = clipText(o.path, 1024);
    const fileName = clipText(o.fileName, 256);
    const mime = clipText(o.mime, 128);
    const sizeBytes = typeof o.sizeBytes === "number" && Number.isFinite(o.sizeBytes) && o.sizeBytes >= 0 ? Math.round(o.sizeBytes) : -1;
    if (!path || !fileName || !mime || sizeBytes < 0 || sizeBytes > CHAT_DELIVERABLE_LIMITS.maxFileSizeBytes) return null;
    if (isSensitiveDeliverablePath(path) || isSensitiveDeliverablePath(fileName)) return null;
    const width = typeof o.width === "number" && Number.isFinite(o.width) && o.width > 0 ? Math.round(o.width) : undefined;
    const height = typeof o.height === "number" && Number.isFinite(o.height) && o.height > 0 ? Math.round(o.height) : undefined;
    const caption = clipText(o.caption, CHAT_DELIVERABLE_LIMITS.maxCaptionChars);
    const alt = clipText(o.alt, CHAT_DELIVERABLE_LIMITS.maxCaptionChars);
    return {
      kind: "photo",
      id,
      version: CHAT_DELIVERABLE_SCHEMA_VERSION,
      sessionKey,
      createdAt,
      token,
      path,
      fileName,
      mime,
      sizeBytes,
      ...(width ? { width } : {}),
      ...(height ? { height } : {}),
      ...(caption ? { caption } : {}),
      ...(alt ? { alt } : {}),
    };
  }

  if (o.kind === "card") {
    const title = clipText(o.title, CHAT_DELIVERABLE_LIMITS.maxTitleChars);
    const html = typeof o.html === "string" ? o.html : "";
    if (!title || !html.trim()) return null;
    if (new TextEncoder().encode(html).byteLength > CHAT_DELIVERABLE_LIMITS.maxCardHtmlBytes) return null;
    const sourcePath = clipText(o.sourcePath, 1024);
    if (sourcePath && isSensitiveDeliverablePath(sourcePath)) return null;
    const heightHintPx = o.heightHintPx !== undefined ? clampWidgetHeightPx(o.heightHintPx) : undefined;
    const summary = clipText(o.summary, CHAT_DELIVERABLE_LIMITS.maxCaptionChars);
    return {
      kind: "card",
      id,
      version: CHAT_DELIVERABLE_SCHEMA_VERSION,
      sessionKey,
      createdAt,
      token,
      title,
      html,
      ...(heightHintPx !== undefined ? { heightHintPx } : {}),
      allowPromptBridge: o.allowPromptBridge === true,
      ...(summary ? { summary } : {}),
      ...(sourcePath ? { sourcePath } : {}),
    };
  }

  return null;
}

/** Parses a `ConvEvent` (or system row text) into a validated `ChatDeliverableItem`, or `null`. */
export function parseChatDeliverableEvent(
  event: { readonly kind?: string; readonly subtype?: string; readonly text: string },
): ChatDeliverableItem | null {
  if (event.kind && event.kind !== "system") return null;
  if (event.subtype && event.subtype !== CHAT_DELIVERABLE_EVENT_SUBTYPE) return null;
  const trimmed = event.text.trim();
  if (!trimmed.startsWith("{") || !trimmed.includes(CHAT_DELIVERABLE_ENVELOPE_TYPE)) return null;
  try {
    const parsed = JSON.parse(trimmed) as Partial<ChatDeliverableEnvelope>;
    if (
      parsed.type !== CHAT_DELIVERABLE_ENVELOPE_TYPE ||
      parsed.version !== CHAT_DELIVERABLE_SCHEMA_VERSION
    ) {
      return null;
    }
    return validateChatDeliverableItem(parsed.item);
  } catch {
    return null;
  }
}

/** Creates a lightweight `ConvEvent` carrying structured deliverable metadata (zero raw file payloads). */
export function buildChatDeliverableConvEvent(
  item: ChatDeliverableItem,
  opts?: { readonly id?: string; readonly pos?: string },
): Extract<ConvEvent, { kind: "system" }> {
  return {
    kind: "system",
    subtype: CHAT_DELIVERABLE_EVENT_SUBTYPE,
    id: opts?.id ?? `deliv:${item.id}`,
    session: item.sessionKey,
    ts: item.createdAt,
    ...(opts?.pos ? { pos: opts.pos } : {}),
    summary: formatDeliverableSummary(item),
    text: encodeChatDeliverableEventText(item),
  };
}

export * from "./chatDeliverableWidget.ts";
