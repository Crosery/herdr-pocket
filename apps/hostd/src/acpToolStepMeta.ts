/**
 * Pure ACP tool-step metadata extractor, secret redactor, and per-turn state merger.
 *
 * Standard ACP harnesses (`omp`, `claude`, `codex`, `antigravity`, `dsh`, etc.) emit
 * rich metadata (`title`, `name`/`toolName`, `kind`, `rawInput`, `locations`, `content`)
 * on `tool_call`, then emit minimal status-only `tool_call_update` frames (`{ toolCallId, status }`)
 * without repeating prior fields. Merging per `toolCallId` preserves human-readable action context
 * across the entire step lifecycle while redacting credentials before crossing the wire.
 */

export interface AcpToolStepMeta {
  toolCallId: string;
  title?: string;
  kind?: string;
  status?: string;
  detail?: string;
  toolName?: string;
}

/** Bounded sizes for streamed ACP tool metadata fields to keep trace rows crisp and frames compact. */
export const ACP_TOOL_STEP_LIMITS = {
  maxTitleChars: 96,
  maxDetailChars: 160,
  maxToolNameChars: 64,
  maxBatchOpsPreview: 4,
  maxLocationsPreview: 2,
  maxGenericFallbackFields: 2,
  maxRawScalarChars: 240,
} as const;

const REDACTED_MARKER = "[REDACTED]";

const SECRET_KEY_RE =
  /password|passwd|pwd|secret|token|api[_-]?key|apikey|authorization|auth[_-]?header|credential|cookie|private[_-]?key/i;

const RAW_TOOL_NAME_TOKEN_RE = /^[a-zA-Z][a-zA-Z0-9_.:-]{0,63}$/;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

function asNonEmptyString(v: unknown): string | undefined {
  if (typeof v !== "string") return undefined;
  const trimmed = v.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function toOneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function clipText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

/**
 * Redacts common bearer tokens, provider API keys, PATs, JWTs, URL credentials,
 * and secret key/value assignments before tool-step metadata is streamed or logged.
 */
export function redactAcpToolSecrets(raw: string): string {
  if (!raw) return raw;
  let out = raw;
  // HTTP basic auth in URLs: https://user:pass@host -> https://user:[REDACTED]@host
  out = out.replace(/(https?:\/\/[^:/@\s]+:)[^@\s]+(@)/gi, `$1${REDACTED_MARKER}$2`);
  // URL secret query parameters
  out = out.replace(
    /([?&](?:token|access_token|refresh_token|api[_-]?key|apikey|key|secret|password|passwd|auth)=)[^&#\s]+/gi,
    `$1${REDACTED_MARKER}`,
  );
  // Bearer / Basic authorization tokens
  out = out.replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{6,}/gi, `$1${REDACTED_MARKER}`);
  // Shell header flags (-H "Authorization: ..." / --header "X-Api-Key: ...")
  out = out.replace(
    /((?:-H|--header)\s+['"]?(?:Authorization|X-Api-Key|X-Auth-Token|Cookie)\s*:\s*)[^'"\r\n]+/gi,
    `$1${REDACTED_MARKER}`,
  );
  // Provider keys and personal access tokens
  out = out.replace(/\bsk-(?:proj-|live-|test-|ant-|or-v1-)?[A-Za-z0-9_-]{8,}\b/g, REDACTED_MARKER);
  out = out.replace(/\bAIza[0-9A-Za-z_-]{16,}\b/g, REDACTED_MARKER);
  out = out.replace(/\bgh[pousr]_[A-Za-z0-9_]{12,}\b/g, REDACTED_MARKER);
  out = out.replace(/\bgithub_pat_[A-Za-z0-9_]{12,}\b/g, REDACTED_MARKER);
  out = out.replace(/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, REDACTED_MARKER);
  // JWTs (full 3-part or truncated 2-part header.payload)
  out = out.replace(/\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]+)?\b/g, REDACTED_MARKER);
  out = out.replace(/\beyJ[A-Za-z0-9_-]{16,}\b/g, REDACTED_MARKER);
  // Key-value assignments (env vars, CLI flags, JSON-like fragments)
  out = out.replace(
    /(\b(?:[A-Z0-9_]*(?:PASSWORD|PASSWD|TOKEN|SECRET|API_KEY|APIKEY|PRIVATE_KEY)|password|passwd|pwd|token|access_token|refresh_token|secret|client_secret|api[_-]?key|apikey|authorization|private[_-]?key)\b\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s&,;'"`]+)/gi,
    `$1${REDACTED_MARKER}`,
  );
  return out;
}

function sanitizeLine(raw: string, maxChars: number): string | undefined {
  const cleaned = toOneLine(redactAcpToolSecrets(raw));
  if (!cleaned) return undefined;
  return clipText(cleaned, maxChars);
}

function firstLine(raw: string): string {
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed) return trimmed;
  }
  return "";
}

function pickStringField(obj: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    if (SECRET_KEY_RE.test(key)) continue;
    const val = asNonEmptyString(obj[key]);
    if (val) return val;
  }
  return undefined;
}

function formatBrowserActInput(input: Record<string, unknown>): string | undefined {
  const op = asNonEmptyString(input.op);
  if (!op) return undefined;
  if (op === "batch" && Array.isArray(input.actions)) {
    const subOps = input.actions
      .map((item) => (isPlainObject(item) ? asNonEmptyString(item.op) : undefined))
      .filter((v): v is string => Boolean(v));
    const preview = subOps.slice(0, ACP_TOOL_STEP_LIMITS.maxBatchOpsPreview).join("→");
    const suffix = subOps.length > ACP_TOOL_STEP_LIMITS.maxBatchOpsPreview ? "…" : "";
    return preview
      ? `batch (${input.actions.length}步: ${preview}${suffix})`
      : `batch (${input.actions.length}步)`;
  }

  const parts: string[] = [op];
  const url = asNonEmptyString(input.url);
  const target = asNonEmptyString(input.target);
  const key = asNonEmptyString(input.key);
  const keys = Array.isArray(input.keys)
    ? input.keys.filter((k): k is string => typeof k === "string" && k.trim().length > 0).map((k) => k.trim())
    : [];
  if (url) parts.push(url);
  else if (target) parts.push(target);
  else if (keys.length > 0) parts.push(keys.join("+"));
  else if (key) parts.push(key);
  else if (typeof input.x === "number" && typeof input.y === "number") {
    parts.push(`(${Math.round(input.x)}, ${Math.round(input.y)})`);
  }
  if (typeof input.holdMs === "number" && Number.isFinite(input.holdMs) && input.holdMs > 0) {
    parts.push(`${Math.round(input.holdMs)}ms`);
  }
  return parts.join(" ");
}

function formatComputerActInput(input: Record<string, unknown>): string | undefined {
  const tool = asNonEmptyString(input.tool);
  if (!tool) return undefined;
  const args = isPlainObject(input.args) ? input.args : undefined;
  const app = args ? pickStringField(args, ["app", "action", "url", "key"]) : undefined;
  return app ? `${tool} ${app}` : tool;
}

function extractDetailFromRawInput(rawInput: unknown): string | undefined {
  if (typeof rawInput === "string") {
    return sanitizeLine(firstLine(rawInput), ACP_TOOL_STEP_LIMITS.maxDetailChars);
  }
  if (!isPlainObject(rawInput)) return undefined;

  // 1. Browser / desktop structured actions
  const browserSummary = formatBrowserActInput(rawInput);
  if (browserSummary) return sanitizeLine(browserSummary, ACP_TOOL_STEP_LIMITS.maxDetailChars);

  const computerSummary = formatComputerActInput(rawInput);
  if (computerSummary) return sanitizeLine(computerSummary, ACP_TOOL_STEP_LIMITS.maxDetailChars);

  // 2. Shell / command execution
  const command = pickStringField(rawInput, ["command", "cmd", "script"]);
  if (command) return sanitizeLine(firstLine(command), ACP_TOOL_STEP_LIMITS.maxDetailChars);

  // 3. Search / grep / query (optionally paired with path)
  const query = pickStringField(rawInput, ["query", "search_query", "q", "pattern", "regex", "glob", "symbol"]);
  const filePath = pickStringField(rawInput, [
    "path",
    "file_path",
    "filePath",
    "target_file",
    "filename",
    "dir",
    "directory",
    "cwd",
  ]);
  if (query && filePath) {
    return sanitizeLine(`${query} (${filePath})`, ACP_TOOL_STEP_LIMITS.maxDetailChars);
  }
  if (query) return sanitizeLine(firstLine(query), ACP_TOOL_STEP_LIMITS.maxDetailChars);
  if (filePath) {
    const line =
      typeof rawInput.line === "number" && Number.isFinite(rawInput.line)
        ? `:${Math.trunc(rawInput.line)}`
        : typeof rawInput.offset === "number" && Number.isFinite(rawInput.offset) && rawInput.offset > 0
          ? `:${Math.trunc(rawInput.offset)}`
          : "";
    return sanitizeLine(`${filePath}${line}`, ACP_TOOL_STEP_LIMITS.maxDetailChars);
  }

  // 4. Web URLs
  const url = pickStringField(rawInput, ["url", "uri", "href"]);
  if (url) return sanitizeLine(url, ACP_TOOL_STEP_LIMITS.maxDetailChars);

  // 5. Subagent / task prompts
  const task = pickStringField(rawInput, ["agent", "task", "goal", "description", "prompt"]);
  if (task) return sanitizeLine(firstLine(task), ACP_TOOL_STEP_LIMITS.maxDetailChars);

  // 6. Safe generic scalar fallback (skipping secret keys and huge blobs)
  const pairs: string[] = [];
  for (const [k, v] of Object.entries(rawInput)) {
    if (SECRET_KEY_RE.test(k)) continue;
    if (typeof v === "string") {
      const trimmed = firstLine(v);
      if (!trimmed || trimmed.length > ACP_TOOL_STEP_LIMITS.maxRawScalarChars) continue;
      pairs.push(`${k}=${trimmed}`);
    } else if (typeof v === "number" && Number.isFinite(v)) {
      pairs.push(`${k}=${v}`);
    } else if (typeof v === "boolean") {
      pairs.push(`${k}=${v}`);
    }
    if (pairs.length >= ACP_TOOL_STEP_LIMITS.maxGenericFallbackFields) break;
  }
  return pairs.length > 0 ? sanitizeLine(pairs.join(", "), ACP_TOOL_STEP_LIMITS.maxDetailChars) : undefined;
}

function extractDetailFromLocations(locations: unknown): string | undefined {
  if (!Array.isArray(locations) || locations.length === 0) return undefined;
  const formatted: string[] = [];
  for (const item of locations) {
    if (typeof item === "string" && item.trim()) {
      formatted.push(item.trim());
    } else if (isPlainObject(item)) {
      const p = asNonEmptyString(item.path);
      if (p) {
        const line = typeof item.line === "number" && Number.isFinite(item.line) ? `:${Math.trunc(item.line)}` : "";
        formatted.push(`${p}${line}`);
      }
    }
    if (formatted.length >= ACP_TOOL_STEP_LIMITS.maxLocationsPreview) break;
  }
  return formatted.length > 0 ? sanitizeLine(formatted.join(", "), ACP_TOOL_STEP_LIMITS.maxDetailChars) : undefined;
}

function extractDetailFromContent(content: unknown): string | undefined {
  if (typeof content === "string") {
    return sanitizeLine(firstLine(content), ACP_TOOL_STEP_LIMITS.maxDetailChars);
  }
  const items = Array.isArray(content) ? content : isPlainObject(content) ? [content] : [];
  for (const entry of items) {
    if (!isPlainObject(entry)) continue;
    if (entry.type === "diff") {
      const diffPath = asNonEmptyString(entry.path);
      if (diffPath) return sanitizeLine(diffPath, ACP_TOOL_STEP_LIMITS.maxDetailChars);
    }
    if (entry.type === "text") {
      const text = asNonEmptyString(entry.text);
      if (text) return sanitizeLine(firstLine(text), ACP_TOOL_STEP_LIMITS.maxDetailChars);
    }
    if (entry.type === "content" && isPlainObject(entry.content) && entry.content.type === "text") {
      const text = asNonEmptyString(entry.content.text);
      if (text) return sanitizeLine(firstLine(text), ACP_TOOL_STEP_LIMITS.maxDetailChars);
    }
  }
  return undefined;
}

/**
 * Extracts normalized, secret-redacted tool metadata from an ACP `tool_call` or `tool_call_update` payload.
 */
export function extractAcpToolStepMeta(update: Record<string, unknown>): AcpToolStepMeta {
  const toolCallId = asNonEmptyString(update.toolCallId) ?? "";
  const kind = asNonEmptyString(update.kind);
  const status = asNonEmptyString(update.status);

  const meta = isPlainObject(update._meta) ? update._meta : undefined;
  const explicitToolName =
    asNonEmptyString(update.toolName) ??
    asNonEmptyString(update.name) ??
    (meta ? asNonEmptyString(meta.toolName) ?? asNonEmptyString(meta.tool) ?? asNonEmptyString(meta.name) : undefined);

  const rawTitle = asNonEmptyString(update.title);
  const title = rawTitle
    ? sanitizeLine(rawTitle, ACP_TOOL_STEP_LIMITS.maxTitleChars)
    : explicitToolName
      ? sanitizeLine(explicitToolName, ACP_TOOL_STEP_LIMITS.maxToolNameChars)
      : undefined;

  const inferredToolName =
    explicitToolName ??
    (rawTitle && RAW_TOOL_NAME_TOKEN_RE.test(rawTitle) ? rawTitle : undefined);
  const toolName = inferredToolName
    ? sanitizeLine(inferredToolName, ACP_TOOL_STEP_LIMITS.maxToolNameChars)
    : undefined;

  const detail =
    extractDetailFromRawInput(update.rawInput) ??
    extractDetailFromLocations(update.locations) ??
    extractDetailFromContent(update.content);

  return {
    toolCallId,
    ...(title ? { title } : {}),
    ...(kind ? { kind } : {}),
    ...(status ? { status } : {}),
    ...(detail ? { detail } : {}),
    ...(toolName ? { toolName } : {}),
  };
}

/**
 * Merges a `tool_call_update` onto the previous step state for the same `toolCallId`,
 * ensuring non-empty `title`, `toolName`, `kind`, and `detail` survive status-only updates.
 */
export function mergeAcpToolStep(
  previous: AcpToolStepMeta | undefined,
  incoming: AcpToolStepMeta,
): AcpToolStepMeta {
  if (!previous) return incoming;
  const toolCallId = incoming.toolCallId || previous.toolCallId;
  const title = incoming.title ?? previous.title;
  const kind = incoming.kind ?? previous.kind;
  const status = incoming.status ?? previous.status;
  const detail = incoming.detail ?? previous.detail;
  const toolName = incoming.toolName ?? previous.toolName;
  return {
    toolCallId,
    ...(title ? { title } : {}),
    ...(kind ? { kind } : {}),
    ...(status ? { status } : {}),
    ...(detail ? { detail } : {}),
    ...(toolName ? { toolName } : {}),
  };
}
