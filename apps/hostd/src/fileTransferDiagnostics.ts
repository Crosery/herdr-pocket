import {
  buildFilePreviewErrorData,
  buildFilePreviewStageData,
  buildFileUploadDoneData,
  buildFileUploadErrorData,
  createFileTraceId,
  type FileTransferRoute,
  type LogLevel,
} from "@herdr-pocket/protocol";

export const HOSTD_FILES_READ_SLOW_MS = 1_000;
export const HOSTD_FILE_TICKET_SLOW_MS = 1_000;
export const HOSTD_DIRECT_PUT_SLOW_MS = 5_000;

export type HostDiagEmitter = (
  level: LogLevel,
  kind: string,
  msg: string,
  data?: Record<string, unknown>,
) => void;

export function mapPutTransportToRoute(transport: string | undefined): FileTransferRoute {
  if (transport === "loopback-http") return "local-http";
  if (transport === "http-direct") return "http-p2p";
  if (transport === "webrtc") return "webrtc";
  if (transport === "chunk-rpc") return "relay-rpc";
  return "unknown";
}

export function emitHostFileReadDiagnostic(
  emit: HostDiagEmitter,
  opts: { pathOrExt?: string; ms: number; bytes?: number; ok: boolean; error?: unknown },
): void {
  if (opts.ok && opts.ms < HOSTD_FILES_READ_SLOW_MS) return;
  const traceId = createFileTraceId("pv");
  if (!opts.ok) {
    const data = buildFilePreviewErrorData({
      traceId,
      ext: opts.pathOrExt,
      route: "relay-rpc",
      stage: "fetch_start",
      ms: opts.ms,
      error: opts.error,
      fallbackExhausted: false,
      bytes: opts.bytes,
    });
    emit("error", "files.preview.error", `hostd files.read failed (${data.errorCode})`, data);
    return;
  }
  const data = buildFilePreviewStageData({
    traceId,
    ext: opts.pathOrExt,
    stage: "fetch_start",
    route: "relay-rpc",
    ms: opts.ms,
    bytes: opts.bytes,
    reason: "slow_host_read",
  });
  emit("warn", "files.preview.stage", `hostd slow files.read (${opts.ms}ms)`, data);
}

export function emitHostFileTicketDiagnostic(
  emit: HostDiagEmitter,
  opts: { pathOrExt?: string; ms: number; bytes?: number; ok: boolean; error?: unknown },
): void {
  if (opts.ok && opts.ms < HOSTD_FILE_TICKET_SLOW_MS) return;
  const traceId = createFileTraceId("pv");
  if (!opts.ok) {
    const data = buildFilePreviewErrorData({
      traceId,
      ext: opts.pathOrExt,
      route: "http-p2p",
      stage: "ticket",
      ms: opts.ms,
      error: opts.error,
      fallbackExhausted: false,
      bytes: opts.bytes,
    });
    emit("error", "files.preview.error", `hostd fileTicket failed (${data.errorCode})`, data);
    return;
  }
  const data = buildFilePreviewStageData({
    traceId,
    ext: opts.pathOrExt,
    stage: "ticket",
    route: "http-p2p",
    ms: opts.ms,
    bytes: opts.bytes,
    reason: "slow_ticket",
  });
  emit("warn", "files.preview.stage", `hostd slow fileTicket (${opts.ms}ms)`, data);
}

export function emitHostDirectPutDiagnostic(
  emit: (
    level: "info" | "warn" | "error",
    msg: string,
    data?: Record<string, unknown>,
    kind?: string,
  ) => void,
  opts: {
    name?: string;
    transport?: string;
    bytes: number;
    totalMs: number;
    ok: boolean;
    error?: unknown;
  },
): void {
  const traceId = createFileTraceId("up");
  const route = mapPutTransportToRoute(opts.transport);
  if (!opts.ok) {
    const data = buildFileUploadErrorData({
      traceId,
      ext: opts.name,
      route,
      ms: opts.totalMs,
      error: opts.error,
      bytes: opts.bytes,
    });
    emit("error", `hostd direct-put failed (${data.errorCode})`, data, "files.upload.error");
    return;
  }
  const data = buildFileUploadDoneData({
    traceId,
    ext: opts.name,
    route,
    bytes: opts.bytes,
    totalMs: opts.totalMs,
  });
  emit(
    opts.totalMs >= HOSTD_DIRECT_PUT_SLOW_MS ? "warn" : "info",
    `hostd direct-put done (${route}, ${opts.totalMs}ms)`,
    data,
    "files.upload.done",
  );
}
