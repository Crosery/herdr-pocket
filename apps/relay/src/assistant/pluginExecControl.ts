import {
  ASSISTANT_ATTACHMENTS_PREFIX,
  type AssistantMediaAssetRecord,
  type AssistantMediaKind,
  type AssistantPluginContext,
} from "@herdr-pocket/protocol";
import { ASSISTANT_ATTACHMENT_ID_RE } from "./attachments.ts";

export interface UploadedAttachmentSnapshot {
  record: {
    id: string;
    kind: string;
    name: string;
    mime: string;
    size: number;
    width?: number;
    height?: number;
    createdAt: number;
  };
  bytes: Uint8Array;
}

/** Read-only resolver for user-uploaded chat attachments (`att_*`) scoped to the active Relay store. */
export type UploadedAttachmentReader = (attachmentId: string) => UploadedAttachmentSnapshot | null;

/**
 * Safely adapts a tenant-scoped uploaded attachment (`att_<32hex>`) into an `AssistantMediaAssetRecord`
 * for read-only plugin consumption (e.g. `video_generate` keyframes). Rejects non-`att_` IDs before
 * calling the reader so arbitrary paths or cross-namespace keys can never be probed.
 */
export function readUploadedAttachmentAsMediaAsset(
  assetId: string,
  reader?: UploadedAttachmentReader,
): { record: AssistantMediaAssetRecord; bytes: Uint8Array } | null {
  if (!reader || !ASSISTANT_ATTACHMENT_ID_RE.test(assetId)) return null;
  const found = reader(assetId);
  if (!found) return null;
  const bytes = new Uint8Array(found.bytes);
  const kind: AssistantMediaKind =
    found.record.kind === "image" ||
    found.record.kind === "video" ||
    found.record.kind === "audio" ||
    found.record.kind === "sticker" ||
    found.record.kind === "svg"
      ? found.record.kind
      : "image";
  return {
    record: {
      assetId: found.record.id,
      url: `${ASSISTANT_ATTACHMENTS_PREFIX}/${found.record.id}`,
      kind,
      mimeType: found.record.mime,
      bytes: bytes.byteLength,
      label: found.record.name,
      tags: ["uploaded-attachment"],
      ...(found.record.width !== undefined ? { width: found.record.width } : {}),
      ...(found.record.height !== undefined ? { height: found.record.height } : {}),
      createdAt: found.record.createdAt,
    },
    bytes,
  };
}

export const PLUGIN_EXEC_META_SYMBOL = Symbol.for("atmamis.pluginExecMeta.v1");

export interface ObservedPluginJob {
  pluginId: string;
  toolName: string;
  jobId: string;
  status: string;
  turnId?: string;
  signal?: AbortSignal;
  aborted?: boolean;
  observedAt: number;
}

export interface ObservedPluginRefusal {
  pluginId: string;
  code: string;
  message: string;
  turnId?: string;
  signal?: AbortSignal;
  observedAt: number;
}

export interface PluginToolExecOptions {
  /** Cancellation signal from the active assistant turn (`turn.signal`). */
  signal?: AbortSignal;
  /** Turn identifier (`turn.traceId`) for per-turn idempotency and duplicate-attachment prevention. */
  turnId?: string;
  /** Enforce full playable video/media track validation before saving or attaching delivered assets. */
  strictMediaDelivery?: boolean;
  /** Optional read-only resolver for user-uploaded chat attachments (`att_*`). */
  readUploadedAttachment?: UploadedAttachmentReader;
  /** Current turn's user message text (for strict same-turn photo-to-video intent binding). */
  userQuery?: string;
  /** Image attachment IDs (`att_*`) uploaded in THIS exact user turn only (never cross-turn). */
  currentTurnImageAttachmentIds?: readonly string[];
}

export interface PluginExecMeta {
  runtimeToken: object;
  turnId?: string;
  signal?: AbortSignal;
  strictMediaDelivery?: boolean;
  imageAutoBlockedByPolicy?: boolean;
  userQuery?: string;
  currentTurnImageAttachmentIds?: readonly string[];
  onJobObserved?: (job: Omit<ObservedPluginJob, "observedAt">) => void;
  onTurnRefusal?: (refusal: Omit<ObservedPluginRefusal, "observedAt">) => void;
}

const MAX_OBSERVED_TURNS = 128;
const MAX_JOBS_PER_TURN = 16;
const LATE_JSON_MAX_BYTES = 64 * 1024;

export function attachPluginExecMeta(ctx: AssistantPluginContext, meta: PluginExecMeta): AssistantPluginContext {
  Object.defineProperty(ctx, PLUGIN_EXEC_META_SYMBOL, {
    value: meta,
    enumerable: false,
    configurable: false,
    writable: false,
  });
  return ctx;
}

export function composeFetchSignal(
  timeoutMs: number,
  leaseSignal?: AbortSignal,
  execSignal?: AbortSignal,
): AbortSignal {
  const signals: AbortSignal[] = [AbortSignal.timeout(timeoutMs)];
  if (leaseSignal) signals.push(leaseSignal);
  if (execSignal) signals.push(execSignal);
  return signals.length === 1 ? signals[0]! : AbortSignal.any(signals);
}

/**
 * Races an underlying `fetch` call against a turn cancellation signal so even a mock
 * or non-aborting transport never blocks turn shutdown or persists late results.
 * When `onLateResponse` is supplied, a late-arriving response after abort can still be
 * inspected strictly for read-only metadata (e.g. a newly created upstream `jobId`),
 * while its body is otherwise cancelled safely with zero unhandled rejections.
 */
export async function raceFetchWithAbort(
  fetchPromise: Promise<Response>,
  execSignal?: AbortSignal,
  onLateResponse?: (res: Response) => Promise<void> | void,
): Promise<Response> {
  if (!execSignal) return fetchPromise;
  if (execSignal.aborted) {
    attachLateDrain(fetchPromise, onLateResponse);
    throw new Error("cancelled");
  }
  return new Promise<Response>((resolve, reject) => {
    let settled = false;
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      attachLateDrain(fetchPromise, onLateResponse);
      reject(new Error("cancelled"));
    };
    execSignal.addEventListener("abort", onAbort, { once: true });
    fetchPromise.then(
      (res) => {
        execSignal.removeEventListener("abort", onAbort);
        if (settled) return;
        if (execSignal.aborted) {
          settled = true;
          void invokeLateHandler(res, onLateResponse);
          reject(new Error("cancelled"));
          return;
        }
        settled = true;
        resolve(res);
      },
      (err) => {
        execSignal.removeEventListener("abort", onAbort);
        if (settled) return;
        settled = true;
        reject(err);
      },
    );
  });
}

function attachLateDrain(
  fetchPromise: Promise<Response>,
  onLateResponse?: (res: Response) => Promise<void> | void,
): void {
  fetchPromise.then(
    (res) => void invokeLateHandler(res, onLateResponse),
    () => {
      // Swallow post-abort transport rejection to prevent unhandledRejection.
    },
  );
}

async function invokeLateHandler(
  res: Response,
  onLateResponse?: (res: Response) => Promise<void> | void,
): Promise<void> {
  if (!onLateResponse) {
    try {
      await res.body?.cancel();
    } catch {
      // ignore
    }
    return;
  }
  try {
    await onLateResponse(res);
  } catch {
    // ignore late metadata observer errors
  } finally {
    try {
      if (res.body && !res.bodyUsed) await res.body.cancel();
    } catch {
      // ignore
    }
  }
}

/**
 * Extracts a bounded JSON `jobId` from a late-arriving POST submit response after user stop
 * without ever persisting any media bytes or trusting unbounded bodies.
 */
export async function extractLateJobIdFromResponse(
  res: Response,
): Promise<{ jobId: string; status: string } | null> {
  if (!res.ok) return null;
  const ct = (res.headers.get("content-type") ?? "").toLowerCase();
  if (ct && !ct.includes("json") && !ct.includes("text/")) return null;
  const cl = Number(res.headers.get("content-length") ?? "");
  if (Number.isFinite(cl) && cl > LATE_JSON_MAX_BYTES) return null;
  const raw = new Uint8Array(await res.arrayBuffer());
  if (raw.byteLength === 0 || raw.byteLength > LATE_JSON_MAX_BYTES) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw).toString("utf8"));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const root = parsed as Record<string, unknown>;
  const data = root.data && typeof root.data === "object" && !Array.isArray(root.data)
    ? (root.data as Record<string, unknown>)
    : {};
  const task = root.task && typeof root.task === "object" && !Array.isArray(root.task)
    ? (root.task as Record<string, unknown>)
    : {};
  for (const box of [root, data, task]) {
    for (const key of ["jobId", "job_id", "task_id", "taskId", "id"] as const) {
      const v = box[key];
      if (typeof v === "string" && v.trim()) {
        const statusRaw = String(data.task_status ?? data.status ?? root.status ?? "queued").trim();
        return { jobId: v.trim(), status: statusRaw || "queued" };
      }
    }
  }
  return null;
}

/**
 * Returns true when a structured JSON tool result explicitly reports `ok: false`
 * (e.g. `video_job_status` observing upstream task FAILURE/CANCELLED) so callers can
 * reflect a failed trace step even when the polling call itself did not throw.
 */
export function isPluginToolOutputFailure(out: string): boolean {
  const trimmed = out.trim();
  if (!trimmed.startsWith("{")) return false;
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    return parsed.ok === false;
  } catch {
    return false;
  }
}

/**
 * Per-runtime bounded ledger of observed async plugin jobs (including late-arriving
 * submissions created right before `stopActiveTurn`) so assistant turns can surface
 * trackable job IDs without persisting cancelled media.
 */
export class ObservedPluginJobTracker {
  private readonly byTurn = new Map<string, ObservedPluginJob[]>();
  private readonly listeners = new Map<string, Set<(job: ObservedPluginJob) => void>>();
  private readonly bySignal = new WeakMap<AbortSignal, ObservedPluginJob[]>();
  private readonly signalListeners = new WeakMap<AbortSignal, Set<(job: ObservedPluginJob) => void>>();
  private readonly refusalsByTurn = new Map<string, ObservedPluginRefusal[]>();
  private readonly refusalsBySignal = new WeakMap<AbortSignal, ObservedPluginRefusal[]>();

  recordRefusal(input: Omit<ObservedPluginRefusal, "observedAt">): ObservedPluginRefusal {
    const item: ObservedPluginRefusal = { ...input, observedAt: Date.now() };
    const turnKey = item.turnId?.trim();
    if (turnKey) {
      let list = this.refusalsByTurn.get(turnKey);
      if (!list) {
        list = [];
        this.refusalsByTurn.set(turnKey, list);
        while (this.refusalsByTurn.size > MAX_OBSERVED_TURNS) {
          const oldest = this.refusalsByTurn.keys().next().value;
          if (!oldest) break;
          this.refusalsByTurn.delete(oldest);
        }
      }
      if (!list.some((r) => r.code === item.code && r.message === item.message)) {
        list.push(item);
        if (list.length > MAX_JOBS_PER_TURN) list.shift();
      }
    }
    if (item.signal) {
      let sList = this.refusalsBySignal.get(item.signal);
      if (!sList) { sList = []; this.refusalsBySignal.set(item.signal, sList); }
      if (!sList.some((r) => r.code === item.code && r.message === item.message)) {
        sList.push(item);
        if (sList.length > MAX_JOBS_PER_TURN) sList.shift();
      }
    }
    return item;
  }

  record(input: Omit<ObservedPluginJob, "observedAt">): ObservedPluginJob {
    const job: ObservedPluginJob = { ...input, observedAt: Date.now() };
    const turnKey = job.turnId?.trim();
    if (turnKey) {
      let list = this.byTurn.get(turnKey);
      if (!list) {
        list = [];
        this.byTurn.set(turnKey, list);
        while (this.byTurn.size > MAX_OBSERVED_TURNS) {
          const oldest = this.byTurn.keys().next().value;
          if (!oldest) break;
          this.byTurn.delete(oldest);
          this.listeners.delete(oldest);
        }
      }
      const existingIdx = list.findIndex((item) => item.pluginId === job.pluginId && item.jobId === job.jobId);
      if (existingIdx >= 0) list[existingIdx] = job;
      else {
        list.push(job);
        if (list.length > MAX_JOBS_PER_TURN) list.shift();
      }
      const cbs = this.listeners.get(turnKey);
      if (cbs) for (const cb of cbs) { try { cb(job); } catch { /* ignore */ } }
    }
    if (job.signal) {
      let sList = this.bySignal.get(job.signal);
      if (!sList) { sList = []; this.bySignal.set(job.signal, sList); }
      const idx = sList.findIndex((item) => item.pluginId === job.pluginId && item.jobId === job.jobId);
      if (idx >= 0) sList[idx] = job;
      else {
        sList.push(job);
        if (sList.length > MAX_JOBS_PER_TURN) sList.shift();
      }
      const sCbs = this.signalListeners.get(job.signal);
      if (sCbs) for (const cb of sCbs) { try { cb(job); } catch { /* ignore */ } }
    }
    return job;
  }

  listForTurn(turnId: string): ObservedPluginJob[] {
    const list = this.byTurn.get(turnId.trim());
    return list ? list.map((j) => ({ ...j })) : [];
  }

  listForSignal(signal: AbortSignal): ObservedPluginJob[] {
    const list = this.bySignal.get(signal);
    return list ? list.map((j) => ({ ...j })) : [];
  }

  subscribeTurn(turnId: string, listener: (job: ObservedPluginJob) => void): () => void {
    const key = turnId.trim();
    if (!key) return () => {};
    let set = this.listeners.get(key);
    if (!set) { set = new Set(); this.listeners.set(key, set); }
    set.add(listener);
    return () => { set?.delete(listener); if (set && set.size === 0) this.listeners.delete(key); };
  }

  subscribeSignal(signal: AbortSignal, listener: (job: ObservedPluginJob) => void): () => void {
    let set = this.signalListeners.get(signal);
    if (!set) { set = new Set(); this.signalListeners.set(signal, set); }
    set.add(listener);
    return () => { set?.delete(listener); if (set && set.size === 0) this.signalListeners.delete(signal); };
  }

  formatTurnNotice(turnId: string): string | null {
    return this.formatJobs(this.listForTurn(turnId));
  }

  formatSignalNotice(signal: AbortSignal): string | null {
    return this.formatJobs(this.listForSignal(signal));
  }

  /**
   * Ensures a completed turn's user-facing reply text preserves two critical facts when the
   * model returned a generic summary:
   * 1. Any still-pending (`queued`/`running`) video job ID (human-readable, no internal tool name)
   *    so later turns and reopened clients can check status without re-submitting.
   * 2. Any unresolved actionable refusal (e.g. dual-frame tail unsupported) so the reason & remedy
   *    are immediately visible in the reply bubble instead of hidden inside collapsed trace details.
   */
  appendReplyNotices(replyText: string, key?: AbortSignal | string): string {
    if (!key) return replyText;
    const jobs = typeof key === "string" ? this.listForTurn(key) : this.listForSignal(key);
    const refusals = typeof key === "string"
      ? (this.refusalsByTurn.get(key.trim()) ?? [])
      : (this.refusalsBySignal.get(key) ?? []);

    let text = replyText;
    const pendingJobs = jobs.filter(
      (j) => (j.status === "queued" || j.status === "running") && !text.includes(j.jobId),
    );
    if (pendingJobs.length > 0) {
      const ids = pendingJobs.map((j) => j.jobId).join("、");
      const note = `（视频任务编号：${ids}，随时可以直接问我查进度或取回成片）`;
      text = text ? `${text}\n${note}` : note;
    }

    const hasDeliveredJob = jobs.some((j) => j.status === "succeeded");
    if (!hasDeliveredJob && refusals.length > 0) {
      for (const r of refusals) {
        if (r.code === "dual_frame_fallback_unsupported" && /不支持尾帧/.test(text) && /停止提交/.test(text)) {
          continue;
        }
        if (text.includes(r.message)) continue;
        text = text ? `${text}\n${r.message}` : r.message;
      }
    }
    return text;
  }

  private formatJobs(jobs: ObservedPluginJob[]): string | null {
    if (jobs.length === 0) return null;
    const ids = jobs.map((j) => j.jobId).join("、");
    return `（已提交的视频任务编号：${ids}，随时可以直接问我查进度或取回视频，不会自动覆盖当前对话）`;
  }
}
