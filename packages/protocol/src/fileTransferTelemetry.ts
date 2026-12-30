/**
 * Shared structured telemetry constants, privacy sanitizers, and state machine for
 * cross-client file preview (`files.preview.*`), upload (`files.upload.*`), and freeze watchdogs.
 */
export const FILE_PREVIEW_STALL_WARN_MS = 4_000;
export const FILE_UPLOAD_STALL_WARN_MS = 5_000;
export const FILE_DIRECT_FIRST_BYTE_TIMEOUT_MS = 3_500;
export const WEBVIEW_HEARTBEAT_INTERVAL_MS = 1_000;
export const WEBVIEW_FREEZE_WARN_MS = 2_500;
export const JS_LAG_SAMPLE_INTERVAL_MS = 250;
export const JS_LAG_FREEZE_THRESHOLD_MS = 400;
export const HOSTD_EVENT_LOOP_SAMPLE_MS = 500;
export const HOSTD_EVENT_LOOP_LAG_WARN_MS = 400;
export const HOSTD_EVENT_LOOP_LAG_ERROR_MS = 1_500;

export const FILE_SIZE_BUCKET_64K_BYTES = 64 * 1024, FILE_SIZE_BUCKET_1M_BYTES = 1024 * 1024;
export const FILE_SIZE_BUCKET_16M_BYTES = 16 * 1024 * 1024, FILE_SIZE_BUCKET_64M_BYTES = 64 * 1024 * 1024;
export const FILE_TELEMETRY_EXT_MAX_LEN = 12, FILE_TELEMETRY_ERROR_CODE_MAX_LEN = 48, FILE_TELEMETRY_TRACE_ID_MAX_LEN = 48;
const BYTES_PER_KILOBIT = 125, MS_PER_SECOND = 1_000, TRACE_SEQ_MOD = 1_000_000;

export type FileTransferRoute = "local-http" | "local-ipc" | "http-p2p" | "webrtc" | "relay-stream" | "relay-rpc" | "unknown";
export type FilePreviewStage = "ticket" | "fetch_start" | "first_byte" | "decode" | "render" | "fallback";
export type FilePreviewEventKind = "files.preview.start" | "files.preview.stage" | "files.preview.ready" | "files.preview.stall" | "files.preview.error";
export type FileUploadEventKind = "files.upload.start" | "files.upload.fallback" | "files.upload.stall" | "files.upload.done" | "files.upload.error";
export type FileSizeBucket = "0" | "lt_64k" | "64k_1m" | "1m_16m" | "16m_64m" | "gt_64m";

export function sanitizeFileExt(raw: string | null | undefined): string {
  if (typeof raw !== "string" || !raw.trim()) return "none";
  const cleaned = raw.split(/[?#]/, 1)[0]?.trim() ?? "";
  const hasSep = /[\\/]/.test(cleaned);
  const base = cleaned.split(/[\\/]/).pop()?.trim() ?? "";
  if (!base) return "none";
  const dot = base.lastIndexOf(".");
  const ext = dot >= 0 ? (hasSep && dot === 0 ? "" : base.slice(dot + 1)) : hasSep ? "" : base;
  return ext.length > 0 && ext.length <= FILE_TELEMETRY_EXT_MAX_LEN && /^[a-z0-9]+$/i.test(ext) ? ext.toLowerCase() : "none";
}

export function classifyFileSizeBucket(bytes: number | null | undefined): FileSizeBucket {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes <= 0) return "0";
  if (bytes < FILE_SIZE_BUCKET_64K_BYTES) return "lt_64k";
  if (bytes < FILE_SIZE_BUCKET_1M_BYTES) return "64k_1m";
  if (bytes < FILE_SIZE_BUCKET_16M_BYTES) return "1m_16m";
  if (bytes < FILE_SIZE_BUCKET_64M_BYTES) return "16m_64m";
  return "gt_64m";
}

export function sanitizeTraceId(raw: string | null | undefined): string {
  if (typeof raw !== "string") return "tr_0";
  const t = raw.trim();
  return /^[A-Za-z0-9_-]{1,48}$/.test(t) ? t : "tr_0";
}

let fileTraceSeq = 0;
export function createFileTraceId(prefix: "pv" | "up" = "pv"): string {
  fileTraceSeq = (fileTraceSeq + 1) % TRACE_SEQ_MOD;
  return `${prefix}_${Date.now().toString(36)}_${fileTraceSeq.toString(36)}`;
}

const clampInt = (n: number | null | undefined): number | undefined =>
  typeof n === "number" && Number.isFinite(n) && n >= 0 ? Math.round(n) : undefined;
const sizeFields = (bytes: number | null | undefined) => {
  const b = clampInt(bytes);
  return b !== undefined ? { bytes: b, sizeBucket: classifyFileSizeBucket(b) } : {};
};

export function computeThroughputKbps(bytes: number, totalMs: number): number {
  if (!Number.isFinite(bytes) || bytes <= 0 || !Number.isFinite(totalMs) || totalMs <= 0) return 0;
  return Math.round((bytes / BYTES_PER_KILOBIT) / (totalMs / MS_PER_SECOND));
}

const ERROR_CODE_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [/first.?byte/i, "first_byte_timeout"], [/stall/i, "stall_timeout"], [/timeout|timed out|超时/i, "timeout"],
  [/abort|cancel|取消/i, "aborted"], [/not.?found|enoent|不存在/i, "not_found"], [/forbidden|eperm|eacces|权限/i, "forbidden"],
  [/unauthoriz|\b401\b/i, "unauthorized"], [/上限|too large|exceeds|\b413\b|oversiz/i, "oversized"],
  [/truncat|不完整|校验/i, "truncated"], [/unsupported|不支持|太旧/i, "unsupported"],
  [/decode|parse|解析/i, "decode_failed"], [/offline|离线|disconnect/i, "offline"], [/network|fetch|socket|econn|reset/i, "network"],
];

const RAW_CODE_SECRET_RE = /(?:token|secret|pass|key|hp_|sk[_-]|gh[pousr]_|github_pat_|xox|aiza)/i;
/** Strict multi-segment snake_case / kebab-case stage or reason code (excludes paths, domains, filenames, prose). */
const STRUCTURED_REASON_CODE_RE = /^[a-z][a-z0-9]*(?:[_-][a-z0-9]+)+$/;

function acceptStructuredReasonCode(raw: string): string | null {
  const norm = raw.trim().toLowerCase();
  if (!norm || norm.length > FILE_TELEMETRY_ERROR_CODE_MAX_LEN) return null;
  if (!STRUCTURED_REASON_CODE_RE.test(norm) || RAW_CODE_SECRET_RE.test(norm)) return null;
  return norm.replace(/-/g, "_");
}

export function sanitizeTransferErrorCode(err: unknown): string {
  const obj = err && typeof err === "object" ? (err as { code?: unknown; name?: unknown; status?: unknown; message?: unknown }) : null;
  if (obj?.name === "AbortError") return "aborted";
  const rawCode = typeof obj?.code === "string" ? obj.code.trim().toLowerCase() : "";
  if (rawCode && /^[a-z0-9_.-]{1,48}$/.test(rawCode) && !RAW_CODE_SECRET_RE.test(rawCode)) return rawCode.replace(/[.-]/g, "_").slice(0, FILE_TELEMETRY_ERROR_CODE_MAX_LEN);
  if (typeof obj?.status === "number" && Number.isInteger(obj.status) && obj.status >= 100 && obj.status < 600) return `http_${obj.status}`;
  if (typeof err === "string") {
    const structured = acceptStructuredReasonCode(err);
    if (structured) return structured;
  }
  const msg = typeof err === "string" ? err : typeof obj?.message === "string" ? obj.message : "";
  const httpMatch = /\bhttp\s*(\d{3})\b/i.exec(msg);
  if (httpMatch) return `http_${httpMatch[1]}`;
  for (const [re, code] of ERROR_CODE_RULES) if (re.test(msg)) return code;
  const structuredMsg = acceptStructuredReasonCode(msg);
  if (structuredMsg) return structuredMsg;
  return "unknown";
}

export const buildFilePreviewStartData = (i: { traceId: string; ext?: string | null; bytes?: number | null; isLocal: boolean; hasDirect: boolean; directKind?: string | null }): Record<string, unknown> => ({
  traceId: sanitizeTraceId(i.traceId), ext: sanitizeFileExt(i.ext), sizeBucket: classifyFileSizeBucket(clampInt(i.bytes)), isLocal: Boolean(i.isLocal), hasDirect: Boolean(i.hasDirect),
  ...(i.directKind ? { directKind: sanitizeTraceId(i.directKind) } : {}), ...sizeFields(i.bytes),
});
export const buildFilePreviewStageData = (i: { traceId: string; ext?: string | null; stage: FilePreviewStage; route: FileTransferRoute; ms: number; bytes?: number | null; reason?: string | null }): Record<string, unknown> => ({
  traceId: sanitizeTraceId(i.traceId), ext: sanitizeFileExt(i.ext), stage: i.stage, route: i.route, ms: clampInt(i.ms) ?? 0, ...sizeFields(i.bytes), ...(i.reason ? { reason: sanitizeTransferErrorCode(i.reason) } : {}),
});
export const buildFilePreviewReadyData = (i: { traceId: string; ext?: string | null; route: FileTransferRoute; totalMs: number; firstByteMs?: number | null; bytes?: number | null; fallbackCount?: number }): Record<string, unknown> => ({
  traceId: sanitizeTraceId(i.traceId), ext: sanitizeFileExt(i.ext), route: i.route, totalMs: clampInt(i.totalMs) ?? 0, ...(clampInt(i.firstByteMs) !== undefined ? { firstByteMs: clampInt(i.firstByteMs) } : {}), ...sizeFields(i.bytes), fallbackCount: clampInt(i.fallbackCount) ?? 0,
});
export const buildFilePreviewStallData = (i: { traceId: string; ext?: string | null; route: FileTransferRoute; stage: FilePreviewStage; ms: number; bytes?: number | null }): Record<string, unknown> => ({
  traceId: sanitizeTraceId(i.traceId), ext: sanitizeFileExt(i.ext), route: i.route, stage: i.stage, ms: clampInt(i.ms) ?? 0, ...sizeFields(i.bytes),
});
export const buildFilePreviewErrorData = (i: { traceId: string; ext?: string | null; route: FileTransferRoute; stage: FilePreviewStage; ms: number; error: unknown; fallbackExhausted: boolean; bytes?: number | null }): Record<string, unknown> => ({
  traceId: sanitizeTraceId(i.traceId), ext: sanitizeFileExt(i.ext), route: i.route, stage: i.stage, ms: clampInt(i.ms) ?? 0, errorCode: sanitizeTransferErrorCode(i.error), fallbackExhausted: Boolean(i.fallbackExhausted), ...sizeFields(i.bytes),
});
export const buildFileUploadStartData = (i: { traceId: string; ext?: string | null; bytes: number; isLocal: boolean; hasDirect: boolean }): Record<string, unknown> => ({
  traceId: sanitizeTraceId(i.traceId), ext: sanitizeFileExt(i.ext), bytes: clampInt(i.bytes) ?? 0, sizeBucket: classifyFileSizeBucket(clampInt(i.bytes)), isLocal: Boolean(i.isLocal), hasDirect: Boolean(i.hasDirect),
});
export const buildFileUploadFallbackData = (i: { traceId: string; ext?: string | null; fromRoute: FileTransferRoute; toRoute: FileTransferRoute; ms: number; reason: unknown; bytes?: number | null }): Record<string, unknown> => ({
  traceId: sanitizeTraceId(i.traceId), ext: sanitizeFileExt(i.ext), fromRoute: i.fromRoute, toRoute: i.toRoute, ms: clampInt(i.ms) ?? 0, reason: sanitizeTransferErrorCode(i.reason), ...sizeFields(i.bytes),
});
export const buildFileUploadStallData = (i: { traceId: string; ext?: string | null; route: FileTransferRoute; ms: number; bytes?: number | null; totalBytes?: number | null }): Record<string, unknown> => ({
  traceId: sanitizeTraceId(i.traceId), ext: sanitizeFileExt(i.ext), route: i.route, ms: clampInt(i.ms) ?? 0, ...(clampInt(i.bytes) !== undefined ? { bytes: clampInt(i.bytes) } : {}), ...(clampInt(i.totalBytes) !== undefined ? { totalBytes: clampInt(i.totalBytes), sizeBucket: classifyFileSizeBucket(clampInt(i.totalBytes)) } : {}),
});
export const buildFileUploadDoneData = (i: { traceId: string; ext?: string | null; route: FileTransferRoute; bytes: number; totalMs: number; retries?: number }): Record<string, unknown> => ({
  traceId: sanitizeTraceId(i.traceId), ext: sanitizeFileExt(i.ext), route: i.route, bytes: clampInt(i.bytes) ?? 0, sizeBucket: classifyFileSizeBucket(clampInt(i.bytes)), totalMs: clampInt(i.totalMs) ?? 0, throughputKbps: computeThroughputKbps(clampInt(i.bytes) ?? 0, clampInt(i.totalMs) ?? 0), retries: clampInt(i.retries) ?? 0,
});
export const buildFileUploadErrorData = (i: { traceId: string; ext?: string | null; route: FileTransferRoute; ms: number; error: unknown; bytes?: number | null; retries?: number }): Record<string, unknown> => ({
  traceId: sanitizeTraceId(i.traceId), ext: sanitizeFileExt(i.ext), route: i.route, ms: clampInt(i.ms) ?? 0, errorCode: sanitizeTransferErrorCode(i.error), ...sizeFields(i.bytes), retries: clampInt(i.retries) ?? 0,
});

export interface FileTransferMachineState { status: "idle" | "active" | "stalled" | "ready" | "error" | "aborted"; route: FileTransferRoute; stage: FilePreviewStage; fallbackCount: number; stallCount: number; firstByteMs: number | null; }
export type FileTransferMachineEvent = { type: "start"; route: FileTransferRoute } | { type: "stage"; stage: FilePreviewStage; route: FileTransferRoute; ms: number } | { type: "tick"; elapsedMs: number; stallWarnMs?: number; firstByteTimeoutMs?: number } | { type: "fallback"; toRoute: FileTransferRoute } | { type: "ready" } | { type: "error" } | { type: "abort" };
export function reduceFileTransferMachine(prev: FileTransferMachineState, ev: FileTransferMachineEvent): FileTransferMachineState {
  if (prev.status === "ready" || prev.status === "error" || prev.status === "aborted") return prev;
  if (ev.type === "start") return { status: "active", route: ev.route, stage: "ticket", fallbackCount: 0, stallCount: 0, firstByteMs: null };
  if (ev.type === "stage") return { ...prev, status: "active", stage: ev.stage, route: ev.route, firstByteMs: ev.stage === "first_byte" && prev.firstByteMs === null ? Math.max(0, Math.round(ev.ms)) : prev.firstByteMs };
  if (ev.type === "fallback") return { ...prev, status: "active", stage: "fallback", route: ev.toRoute, fallbackCount: prev.fallbackCount + 1 };
  if (ev.type === "tick") {
    if ((prev.route === "http-p2p" || prev.route === "webrtc") && prev.firstByteMs === null && ev.elapsedMs >= (ev.firstByteTimeoutMs ?? FILE_DIRECT_FIRST_BYTE_TIMEOUT_MS)) return { ...prev, status: "active", stage: "fallback", route: "relay-stream", fallbackCount: prev.fallbackCount + 1 };
    return prev.status === "active" && ev.elapsedMs >= (ev.stallWarnMs ?? FILE_PREVIEW_STALL_WARN_MS) ? { ...prev, status: "stalled", stallCount: prev.stallCount + 1 } : prev;
  }
  return { ...prev, status: ev.type === "ready" ? "ready" : ev.type === "error" ? "error" : "aborted" };
}
