import { useSyncExternalStore } from "react";
import { nativeLog } from "./tauriCore";

export type LogLevel = "debug" | "info" | "warn" | "error";

export interface LogEntry { id: number; ts: number; level: LogLevel; scope: string; msg: string; data?: Record<string, unknown>; }

export interface LogStoreState { entries: LogEntry[]; }
export interface WebRelayLogEntry { ts: number; level: LogLevel; kind: string; msg: string; data?: Record<string, unknown>; platform?: string; appVersion?: string; }
export type WebLogUploadResult =
  | boolean
  | { ok: true }
  | { ok: false; status?: number; retryable?: boolean; retryAfterMs?: number; unsupported?: boolean };

export interface LogAuditGapRecord {
  ts: number; stage: "local" | "upload";
  reason: "local_storage_full" | "local_write_error" | "local_rotated_unwritten" | "upload_rejected_4xx" | "upload_queue_overflow";
  count: number; fromSeq?: number; toSeq?: number; detail?: string;
}

export interface LogAuditSnapshot {
  runId: string; emittedCount: number; lastEventSeq: number;
  localPersistedCount: number; lastLocalPersistedSeq: number; localPendingCount: number;
  localWriteFailureCount: number; localRetryCount: number; localRotatedCount: number;
  localGapCount: number; storageFull: boolean; uploadEnabled: boolean; uploadUnsupported: boolean;
  uploadEnqueuedCount: number; uploadedCount: number; lastUploadedSeq: number;
  uploadPendingCount: number; uploadRetryCount: number; uploadRateLimitCount: number;
  uploadGapCount: number; gaps: readonly LogAuditGapRecord[];
}

export interface LocalLogStorageAdapter {
  getItem: (key: string) => string | null; setItem: (key: string, value: string) => void; removeItem: (key: string) => void;
}

export const MAX_LOG_ENTRIES = 2_000;
export const MAX_PENDING_LOG_ENTRIES = 2_000;
const WEB_RELAY_BATCH_SIZE = 200;
const NATIVE_WRITE_BATCH_CONCURRENCY = 16;
const WEB_UPLOAD_INTERVAL_MS = 5_000;
const LOG_FLUSH_INTERVAL_MS = 400;
const LOCAL_JOURNAL_CHUNK_SIZE = 32;
const LOCAL_JOURNAL_MAX_CHUNKS = 250;
const MAX_LOG_MSG_CHARS = 2_000;
const MAX_WEB_RELAY_SCOPE_CHARS = 40;
const MAX_WEB_RELAY_MSG_CHARS = 500;
const MAX_AUDIT_GAPS = 64;
const LOCAL_META_KEY = "hp_audit_journal_meta_v1";
const LOCAL_SEQ_KEY = "hp_audit_seq_v1";
const LOCAL_CHUNK_PREFIX = "hp_audit_journal_chunk_v1:";
const LOCAL_WAL_PREFIX = "hp_audit_wal_v1:";
const LOCAL_WAL_META_PREFIX = "hp_audit_wal_meta_v1:";
const LOCAL_UPLOAD_PREF_KEY = "hp_audit_upload_enabled_v1";

interface PersistedChunkMeta { id: string; minSeq: number; maxSeq: number; count: number; runId: string; uploadable: boolean; destKey: string; }
interface PersistedJournalMeta {
  lastSeq: number; lastUploadedSeq: number; lastUploadedRunId: string;
  uploadedSeqByDest: Record<string, number>; activeWals: string[]; chunks: PersistedChunkMeta[];
}
interface WalMeta { n: number; u: boolean; d: string; minSeq: number; maxSeq: number; }
interface PendingLocalEntry { entry: LogEntry; uploadable: boolean; destKey: string; }
interface QueuedRelayItem { entry: WebRelayLogEntry; destKey: string; bindEpoch: number; dedupKey: string; }

function createRunId(): string { return `r_${Date.now().toString(36)}_${Math.floor(Math.random() * 0xffffff).toString(36).padStart(5, "0")}`; }

function freshState(uploadOn = true) {
  return {
    runId: createRunId(), seq: 0, emittedCount: 0, localPersistedCount: 0, lastLocalPersistedSeq: 0,
    localWriteFailureCount: 0, localRetryCount: 0, localRotatedCount: 0, localGapCount: 0,
    storageFull: false, uploadEnabled: uploadOn, uploadUnsupported: false, uploadEnqueuedCount: 0,
    uploadedCount: 0, lastUploadedSeq: 0, uploadRetryCount: 0, uploadRateLimitCount: 0, uploadGapCount: 0,
    gaps: [] as LogAuditGapRecord[],
    pendingQueue: [] as LogEntry[], pendingHead: 0, nativeFlushing: false, inFlightNativeCount: 0,
    microtaskFlushQueued: false,
    activeChunkSeq: 0, walRegistered: false, walEntries: [] as LogEntry[], walUploadable: uploadOn, walDestKey: "",
    localPendingRetry: [] as PendingLocalEntry[], hydratedFromStorage: false,
    enqueuedDedupKeys: new Set<string>(),
    webRelayQueue: [] as QueuedRelayItem[], webRelayHead: 0,
    webUploader: null as ((batch: WebRelayLogEntry[]) => Promise<WebLogUploadResult>) | null,
    webUploading: false, uploadBackoffUntil: 0, webActiveBatchSize: WEB_RELAY_BATCH_SIZE,
    activeDestKey: "", transportBindEpoch: 0,
  };
}

let rt = freshState(true);
let customStorage: LocalLogStorageAdapter | null | undefined = undefined;
let flushTimer: ReturnType<typeof setTimeout> | null = null;
let uiNotifyTimer: ReturnType<typeof setTimeout> | null = null;
let webUploadTimer: ReturnType<typeof setInterval> | null = null;

// Stage 1: Fixed-size O(1) display ring for LogsPane UI (strictly decoupled from persistence/upload).
const ring: Array<LogEntry | undefined> = new Array(MAX_LOG_ENTRIES);
let ringHead = 0, ringSize = 0, lastUiNotifyAt = 0, uiDirty = false;
let ringSnapshot: LogStoreState | null = { entries: [] };
let uiSnapshot: LogStoreState = { entries: [] };
const directListeners = new Set<() => void>();
const uiListeners = new Set<() => void>();

function getStorage(): LocalLogStorageAdapter | null {
  if (customStorage !== undefined) return customStorage;
  try { return typeof localStorage !== "undefined" ? localStorage : null; } catch { return null; }
}

function unrefTimer(timer: ReturnType<typeof setTimeout> | ReturnType<typeof setInterval>): void {
  if (typeof timer === "object" && timer !== null && "unref" in timer && typeof (timer as { unref?: () => void }).unref === "function") (timer as { unref: () => void }).unref();
}
function recordGap(gap: Omit<LogAuditGapRecord, "ts">): void {
  rt.gaps.push({ ts: Date.now(), ...gap });
  if (rt.gaps.length > MAX_AUDIT_GAPS) rt.gaps.splice(0, rt.gaps.length - MAX_AUDIT_GAPS);
}

function entryDedupKey(entry: { id?: number; data?: Record<string, unknown> }): string {
  const r = typeof entry.data?._run === "string" ? entry.data._run : "";
  const s = typeof entry.data?._seq === "number" ? entry.data._seq : (typeof entry.id === "number" ? entry.id : 0);
  return r && s > 0 ? `${r}:${s}` : `id:${s}`;
}

function readFreshJournalMeta(st: LocalLogStorageAdapter): PersistedJournalMeta {
  try {
    const raw = st.getItem(LOCAL_META_KEY);
    const p = raw ? (JSON.parse(raw) as Partial<PersistedJournalMeta>) : null;
    if (p && typeof p === "object") {
      const uploadedSeqByDest: Record<string, number> = {};
      if (p.uploadedSeqByDest && typeof p.uploadedSeqByDest === "object") {
        for (const [k, v] of Object.entries(p.uploadedSeqByDest)) {
          if (typeof v === "number" && Number.isFinite(v) && v >= 0) uploadedSeqByDest[k] = Math.floor(v);
        }
      }
      const chunks: PersistedChunkMeta[] = Array.isArray(p.chunks)
        ? p.chunks
            .filter((c): c is PersistedChunkMeta => Boolean(c && typeof c === "object" && (typeof c.id === "string" || typeof c.id === "number")))
            .map((c) => ({
              id: String(c.id), minSeq: Number(c.minSeq) || 0, maxSeq: Number(c.maxSeq) || 0,
              count: Number(c.count) || 0, runId: typeof c.runId === "string" ? c.runId : "",
              uploadable: c.uploadable === true, destKey: typeof c.destKey === "string" ? c.destKey : "",
            }))
        : [];
      const activeWals = Array.isArray(p.activeWals) ? p.activeWals.filter((x): x is string => typeof x === "string" && x.length > 0) : [];
      return {
        lastSeq: typeof p.lastSeq === "number" && p.lastSeq > 0 ? Math.floor(p.lastSeq) : 0,
        lastUploadedSeq: typeof p.lastUploadedSeq === "number" && p.lastUploadedSeq > 0 ? Math.floor(p.lastUploadedSeq) : 0,
        lastUploadedRunId: typeof p.lastUploadedRunId === "string" ? p.lastUploadedRunId : "",
        uploadedSeqByDest, activeWals, chunks,
      };
    }
  } catch { /* ignore corrupt meta */ }
  return { lastSeq: 0, lastUploadedSeq: 0, lastUploadedRunId: "", uploadedSeqByDest: {}, activeWals: [], chunks: [] };
}

function destUploadedWatermark(meta: PersistedJournalMeta, destKey: string): number {
  if (Object.prototype.hasOwnProperty.call(meta.uploadedSeqByDest, destKey)) return meta.uploadedSeqByDest[destKey]!;
  return destKey === "" ? meta.lastUploadedSeq : 0;
}

function saveJournalMeta(st: LocalLogStorageAdapter, meta: PersistedJournalMeta): boolean {
  try { st.setItem(LOCAL_META_KEY, JSON.stringify(meta)); return true; } catch { return false; }
}

function readWalMeta(st: LocalLogStorageAdapter, runId: string): WalMeta | null {
  try {
    const raw = st.getItem(`${LOCAL_WAL_META_PREFIX}${runId}`);
    if (!raw) return null;
    const p = JSON.parse(raw) as Partial<WalMeta>;
    if (!p || typeof p.n !== "number" || p.n <= 0) return null;
    return { n: Math.floor(p.n), u: p.u === true, d: typeof p.d === "string" ? p.d : "", minSeq: Number(p.minSeq) || 0, maxSeq: Number(p.maxSeq) || 0 };
  } catch { return null; }
}

function readWalEntries(st: LocalLogStorageAdapter, runId: string, count: number): LogEntry[] {
  const out: LogEntry[] = [];
  for (let i = 0; i < count; i += 1) {
    try {
      const raw = st.getItem(`${LOCAL_WAL_PREFIX}${runId}:${i}`);
      const parsed = raw ? (JSON.parse(raw) as LogEntry[]) : null;
      if (Array.isArray(parsed)) out.push(...parsed);
    } catch { /* skip damaged slot */ }
  }
  return out;
}

function toRelayEntry(entry: LogEntry): WebRelayLogEntry {
  return {
    ts: entry.ts, level: entry.level,
    kind: entry.scope.slice(0, MAX_WEB_RELAY_SCOPE_CHARS) || "web",
    msg: entry.msg.slice(0, MAX_WEB_RELAY_MSG_CHARS),
    ...(entry.data ? { data: entry.data } : {}),
  };
}

function enqueuePersistedUploadableChunks(st: LocalLogStorageAdapter, targetDestKey: string): void {
  if (nativeLog.available() || !rt.uploadEnabled) return;
  const meta = readFreshJournalMeta(st);
  const watermark = destUploadedWatermark(meta, targetDestKey);
  const collected: LogEntry[] = [];
  for (const c of meta.chunks) {
    if (!c.uploadable || c.destKey !== targetDestKey || c.maxSeq <= watermark) continue;
    try {
      const raw = st.getItem(`${LOCAL_CHUNK_PREFIX}${c.id}`);
      const parsed = raw ? (JSON.parse(raw) as LogEntry[]) : null;
      if (Array.isArray(parsed)) for (const item of parsed) if (item && item.id > watermark) collected.push(item);
    } catch { /* skip damaged chunk */ }
  }
  for (const wid of meta.activeWals) {
    const wm = readWalMeta(st, wid);
    if (!wm || !wm.u || wm.d !== targetDestKey || wm.maxSeq <= watermark) continue;
    for (const item of readWalEntries(st, wid, wm.n)) if (item && item.id > watermark) collected.push(item);
  }
  collected.sort((a, b) => a.id - b.id);
  for (const item of collected) {
    const dk = entryDedupKey(item);
    if (rt.enqueuedDedupKeys.has(dk)) continue;
    rt.enqueuedDedupKeys.add(dk);
    rt.webRelayQueue.push({ entry: toRelayEntry(item), destKey: targetDestKey, bindEpoch: rt.transportBindEpoch, dedupKey: dk });
    rt.uploadEnqueuedCount += 1;
  }
}

function readNextMonotonicSeq(st: LocalLogStorageAdapter | null): number {
  let diskSeq = 0;
  if (st) {
    try {
      const raw = st.getItem(LOCAL_SEQ_KEY);
      if (raw) { const n = Number(raw); if (Number.isSafeInteger(n) && n > 0) diskSeq = n; }
    } catch { /* ignore */ }
  }
  const next = Math.max(rt.seq, diskSeq) + 1;
  rt.seq = next;
  if (st) { try { st.setItem(LOCAL_SEQ_KEY, String(next)); } catch { /* quota handled on wal write */ } }
  return next;
}

function ensureHydrated(): void {
  if (rt.hydratedFromStorage) return;
  rt.hydratedFromStorage = true;
  const st = getStorage();
  if (!st) return;
  try {
    const pref = st.getItem(LOCAL_UPLOAD_PREF_KEY);
    if (pref === "0") rt.uploadEnabled = false;
    else if (pref === "1") rt.uploadEnabled = true;
  } catch { /* ignore */ }
  const meta = readFreshJournalMeta(st);
  let diskSeq = meta.lastSeq;
  try { const rawSeq = Number(st.getItem(LOCAL_SEQ_KEY) ?? "0"); if (Number.isSafeInteger(rawSeq) && rawSeq > diskSeq) diskSeq = rawSeq; } catch { /* ignore */ }
  if (diskSeq > rt.seq) rt.seq = diskSeq;
  const wm = destUploadedWatermark(meta, rt.activeDestKey);
  if (wm > rt.lastUploadedSeq) rt.lastUploadedSeq = wm;
  enqueuePersistedUploadableChunks(st, rt.activeDestKey);
}

function pushRingEntry(entry: LogEntry): void {
  if (ringSize < MAX_LOG_ENTRIES) { ring[(ringHead + ringSize) % MAX_LOG_ENTRIES] = entry; ringSize += 1; }
  else { ring[ringHead] = entry; ringHead = (ringHead + 1) % MAX_LOG_ENTRIES; }
  ringSnapshot = null;
  uiDirty = true;
}

function materializeRingSnapshot(): LogStoreState {
  if (ringSnapshot !== null) return ringSnapshot;
  const entries = new Array<LogEntry>(ringSize);
  for (let i = 0; i < ringSize; i += 1) entries[i] = ring[(ringHead + i) % MAX_LOG_ENTRIES]!;
  ringSnapshot = { entries };
  return ringSnapshot;
}

function publishUiSnapshot(immediate = false): void {
  if (!uiDirty || uiListeners.size === 0) return;
  const now = Date.now();
  if (!immediate && lastUiNotifyAt > 0 && now - lastUiNotifyAt < LOG_FLUSH_INTERVAL_MS) {
    if (uiNotifyTimer === null) {
      uiNotifyTimer = setTimeout(() => { uiNotifyTimer = null; publishUiSnapshot(true); }, Math.max(1, LOG_FLUSH_INTERVAL_MS - (now - lastUiNotifyAt)));
      unrefTimer(uiNotifyTimer);
    }
    return;
  }
  if (uiNotifyTimer !== null) { clearTimeout(uiNotifyTimer); uiNotifyTimer = null; }
  uiSnapshot = materializeRingSnapshot();
  uiDirty = false;
  lastUiNotifyAt = now;
  for (const l of uiListeners) l();
}

const pendingLength = () => rt.pendingQueue.length - rt.pendingHead;
const webRelayLength = () => rt.webRelayQueue.length - rt.webRelayHead;

function drainPending(maxCount: number): LogEntry[] {
  const len = pendingLength();
  if (len === 0) return [];
  const take = Math.min(len, maxCount);
  const batch = rt.pendingQueue.slice(rt.pendingHead, rt.pendingHead + take);
  rt.pendingHead += take;
  if (rt.pendingHead >= rt.pendingQueue.length) { rt.pendingQueue = []; rt.pendingHead = 0; }
  else if (rt.pendingHead >= 1024) { rt.pendingQueue = rt.pendingQueue.slice(rt.pendingHead); rt.pendingHead = 0; }
  return batch;
}

function requeuePendingFront(entries: LogEntry[]): void {
  if (entries.length === 0) return;
  rt.pendingQueue = [...entries, ...(rt.pendingHead === 0 ? rt.pendingQueue : rt.pendingQueue.slice(rt.pendingHead))];
  rt.pendingHead = 0;
}

function compactWebRelayQueueIfNeeded(): void {
  if (rt.webRelayHead === 0) return;
  if (rt.webRelayHead >= rt.webRelayQueue.length) { rt.webRelayQueue = []; rt.webRelayHead = 0; }
  else if (rt.webRelayHead >= 1024) { rt.webRelayQueue = rt.webRelayQueue.slice(rt.webRelayHead); rt.webRelayHead = 0; }
}

function requeueWebRelayFront(batch: QueuedRelayItem[]): void {
  if (batch.length === 0) return;
  rt.webRelayQueue = [...batch, ...(rt.webRelayHead === 0 ? rt.webRelayQueue : rt.webRelayQueue.slice(rt.webRelayHead))];
  rt.webRelayHead = 0;
}

function safeRemoveItem(st: LocalLogStorageAdapter, key: string): void {
  try { st.removeItem(key); } catch { /* ignore */ }
}

function recordLocalQuotaFull(toWrite: readonly LogEntry[], detail: string, countGap: boolean): void {
  rt.storageFull = true;
  rt.localWriteFailureCount += 1;
  if (countGap) rt.localGapCount += toWrite.length;
  recordGap({ stage: "local", reason: "local_storage_full", count: toWrite.length, fromSeq: toWrite[0]?.id, toSeq: toWrite[toWrite.length - 1]?.id, detail });
}

function evictOneUploadedChunk(st: LocalLogStorageAdapter, meta: PersistedJournalMeta, excludeId?: string): boolean {
  const idx = meta.chunks.findIndex((c) => c.id !== excludeId && (!c.uploadable || c.maxSeq <= destUploadedWatermark(meta, c.destKey)));
  if (idx < 0) return false;
  const evicted = meta.chunks.splice(idx, 1)[0]!;
  safeRemoveItem(st, `${LOCAL_CHUNK_PREFIX}${evicted.id}`);
  rt.localRotatedCount += evicted.count;
  return true;
}

/** Compacts this tab's unsealed O(1) WAL slots into one sealed chunk and updates meta ONCE per 32 entries. */
function compactActiveWal(st: LocalLogStorageAdapter): boolean {
  if (rt.walEntries.length === 0) return true;
  const entries = rt.walEntries;
  const chunkId = `${rt.runId}:${++rt.activeChunkSeq}`;
  const chunkKey = `${LOCAL_CHUNK_PREFIX}${chunkId}`;
  const payload = JSON.stringify(entries);
  const tryWrite = () => { try { st.setItem(chunkKey, payload); return true; } catch { return false; } };
  let written = tryWrite();
  const meta = readFreshJournalMeta(st);
  while (!written && evictOneUploadedChunk(st, meta, chunkId)) written = tryWrite();
  if (!written) return false;
  meta.chunks.push({
    id: chunkId, minSeq: entries[0]!.id, maxSeq: entries[entries.length - 1]!.id,
    count: entries.length, runId: rt.runId, uploadable: rt.walUploadable, destKey: rt.walDestKey,
  });
  meta.lastSeq = Math.max(meta.lastSeq, entries[entries.length - 1]!.id);
  while (meta.chunks.length > LOCAL_JOURNAL_MAX_CHUNKS) {
    const oldest = meta.chunks[0]!;
    if (oldest.id === chunkId || (oldest.uploadable && oldest.maxSeq > destUploadedWatermark(meta, oldest.destKey))) break;
    meta.chunks.shift();
    safeRemoveItem(st, `${LOCAL_CHUNK_PREFIX}${oldest.id}`);
    rt.localRotatedCount += oldest.count;
  }
  if (!saveJournalMeta(st, meta)) { safeRemoveItem(st, chunkKey); return false; }
  const count = entries.length;
  for (let i = 0; i < count; i += 1) safeRemoveItem(st, `${LOCAL_WAL_PREFIX}${rt.runId}:${i}`);
  safeRemoveItem(st, `${LOCAL_WAL_META_PREFIX}${rt.runId}`);
  rt.walEntries = [];
  return true;
}

/** O(1) synchronous durable append per log (eliminates O(N^2) write amplification while surviving sudden tab close). */
function persistOneEntry(st: LocalLogStorageAdapter, entry: LogEntry, uploadable: boolean, destKey: string, isRetry: boolean): boolean {
  if (rt.walEntries.length > 0 && (rt.walUploadable !== uploadable || rt.walDestKey !== destKey)) {
    compactActiveWal(st);
  }
  if (!rt.walRegistered) {
    const meta = readFreshJournalMeta(st);
    if (!meta.activeWals.includes(rt.runId)) {
      meta.activeWals.push(rt.runId);
      if (meta.activeWals.length > 16) meta.activeWals.splice(0, meta.activeWals.length - 16);
      if (!saveJournalMeta(st, meta)) {
        while (evictOneUploadedChunk(st, meta) && !saveJournalMeta(st, meta)) { /* evict */ }
        if (!saveJournalMeta(st, meta)) { recordLocalQuotaFull([entry], "local_journal_meta_quota_exceeded", !isRetry); return false; }
      }
    }
    rt.walRegistered = true;
  }
  const slot = rt.walEntries.length;
  const slotKey = `${LOCAL_WAL_PREFIX}${rt.runId}:${slot}`;
  const slotPayload = JSON.stringify([entry]);
  const writeSlot = () => { try { st.setItem(slotKey, slotPayload); return true; } catch { return false; } };
  let ok = writeSlot();
  if (!ok) {
    const meta = readFreshJournalMeta(st);
    while (!ok && evictOneUploadedChunk(st, meta)) { saveJournalMeta(st, meta); ok = writeSlot(); }
  }
  if (!ok) { recordLocalQuotaFull([entry], "local_journal_quota_exceeded", !isRetry); return false; }
  const wm: WalMeta = {
    n: slot + 1, u: uploadable, d: destKey,
    minSeq: slot === 0 ? entry.id : rt.walEntries[0]!.id, maxSeq: entry.id,
  };
  try { st.setItem(`${LOCAL_WAL_META_PREFIX}${rt.runId}`, JSON.stringify(wm)); }
  catch { safeRemoveItem(st, slotKey); recordLocalQuotaFull([entry], "local_wal_meta_quota_exceeded", !isRetry); return false; }
  rt.walUploadable = uploadable;
  rt.walDestKey = destKey;
  rt.walEntries.push(entry);
  rt.storageFull = false;
  rt.localPersistedCount += 1;
  rt.lastLocalPersistedSeq = Math.max(rt.lastLocalPersistedSeq, entry.id);
  if (rt.walEntries.length >= LOCAL_JOURNAL_CHUNK_SIZE) compactActiveWal(st);
  return true;
}

function flushLocalJournal(compact = false): void {
  const st = getStorage();
  if (!st) return;
  while (rt.localPendingRetry.length > 0) {
    const next = rt.localPendingRetry[0]!;
    if (!persistOneEntry(st, next.entry, next.uploadable, next.destKey, true)) break;
    rt.localPendingRetry.shift();
  }
  if (compact && rt.walEntries.length > 0) compactActiveWal(st);
}

/** Reads all locally persisted audit journal entries (sealed chunks + uncompacted crash-safe WAL slots). */
export function readLocalAuditJournal(): LogEntry[] {
  ensureHydrated();
  const st = getStorage();
  if (!st) return [];
  const meta = readFreshJournalMeta(st);
  const byKey = new Map<string, LogEntry>();
  for (const c of meta.chunks) {
    try {
      const raw = st.getItem(`${LOCAL_CHUNK_PREFIX}${c.id}`);
      const parsed = raw ? (JSON.parse(raw) as LogEntry[]) : null;
      if (Array.isArray(parsed)) for (const item of parsed) if (item) byKey.set(entryDedupKey(item), item);
    } catch { /* skip damaged chunk */ }
  }
  for (const wid of meta.activeWals) {
    const wm = readWalMeta(st, wid);
    if (!wm) continue;
    for (const item of readWalEntries(st, wid, wm.n)) if (item) byKey.set(entryDedupKey(item), item);
  }
  return [...byKey.values()].sort((a, b) => a.id - b.id);
}

function normalizeUploadResult(raw: WebLogUploadResult) {
  if (typeof raw === "boolean") return { ok: raw, status: undefined, retryable: !raw, retryAfterMs: undefined, unsupported: false };
  if (raw.ok) return { ok: true, status: undefined, retryable: false, retryAfterMs: undefined, unsupported: false };
  const status = raw.status;
  const unsupported = Boolean(raw.unsupported || status === 404);
  const retryable = !unsupported && (raw.retryable ?? (status === undefined || status === 429 || status === 408 || status === 401 || status === 403 || status >= 500));
  return { ok: false, status, retryable, retryAfterMs: raw.retryAfterMs, unsupported };
}

export async function flushWebRelayLogs(opts?: { ignoreBackoff?: boolean }): Promise<void> {
  if (rt.webUploading || !rt.webUploader || !rt.uploadEnabled || rt.uploadUnsupported || webRelayLength() === 0) return;
  if (!opts?.ignoreBackoff && rt.uploadBackoffUntil > Date.now()) return;
  rt.webUploading = true;
  try {
    while (webRelayLength() > 0 && rt.uploadEnabled && !rt.uploadUnsupported) {
      const uploader: ((batch: WebRelayLogEntry[]) => Promise<WebLogUploadResult>) | null = rt.webUploader;
      if (!uploader) break;
      const sendEpoch = rt.transportBindEpoch;
      const sendDest = rt.activeDestKey;
      const end = Math.min(rt.webRelayQueue.length, rt.webRelayHead + rt.webActiveBatchSize);
      const batchItems = rt.webRelayQueue.slice(rt.webRelayHead, end);
      rt.webRelayHead = end;
      compactWebRelayQueueIfNeeded();
      const eligible = batchItems.filter((it) => it.bindEpoch === sendEpoch && it.destKey === sendDest);
      if (eligible.length === 0) continue;
      let raw: WebLogUploadResult;
      try { raw = await uploader(eligible.map((it) => it.entry)); } catch { raw = { ok: false, retryable: true }; }
      if (rt.webUploader !== uploader || rt.transportBindEpoch !== sendEpoch || rt.activeDestKey !== sendDest) break;
      const outcome = normalizeUploadResult(raw);
      if (outcome.ok) {
        rt.uploadedCount += eligible.length;
        let maxAckSeq = 0;
        for (const item of eligible) {
          const s = typeof item.entry.data?._seq === "number" ? item.entry.data._seq : 0;
          if (s > maxAckSeq) maxAckSeq = s;
        }
        if (maxAckSeq > rt.lastUploadedSeq) rt.lastUploadedSeq = maxAckSeq;
        const st = getStorage();
        if (st && maxAckSeq > 0) {
          const meta = readFreshJournalMeta(st);
          const prevDestWm = destUploadedWatermark(meta, sendDest);
          meta.uploadedSeqByDest[sendDest] = Math.max(prevDestWm, maxAckSeq);
          if (sendDest === "") meta.lastUploadedSeq = Math.max(meta.lastUploadedSeq, maxAckSeq);
          meta.lastUploadedRunId = rt.runId;
          saveJournalMeta(st, meta);
        }
        rt.uploadBackoffUntil = 0;
        continue;
      }
      if (outcome.unsupported) { rt.uploadUnsupported = true; requeueWebRelayFront(eligible); break; }
      if (outcome.status === 413 && eligible.length > 1) {
        rt.webActiveBatchSize = Math.max(1, Math.floor(eligible.length / 2));
        requeueWebRelayFront(eligible);
        rt.uploadRetryCount += 1;
        continue;
      }
      if (outcome.retryable) {
        if (outcome.status === 429) rt.uploadRateLimitCount += 1;
        rt.uploadRetryCount += 1;
        if (typeof outcome.retryAfterMs === "number" && outcome.retryAfterMs > 0) rt.uploadBackoffUntil = Date.now() + outcome.retryAfterMs;
        requeueWebRelayFront(eligible);
        break;
      }
      rt.uploadGapCount += eligible.length;
      recordGap({ stage: "upload", reason: "upload_rejected_4xx", count: eligible.length, detail: `http_${outcome.status ?? "4xx"}` });
    }
  } finally {
    rt.webUploading = false;
  }
}

export function setLogUploadEnabled(enabled: boolean): void {
  ensureHydrated();
  const next = Boolean(enabled);
  const st = getStorage();
  if (rt.uploadEnabled !== next && st && rt.walEntries.length > 0) compactActiveWal(st);
  rt.uploadEnabled = next;
  if (st) { try { st.setItem(LOCAL_UPLOAD_PREF_KEY, rt.uploadEnabled ? "1" : "0"); } catch { /* ignore */ } }
  if (!rt.uploadEnabled) { rt.webRelayQueue = []; rt.webRelayHead = 0; rt.enqueuedDedupKeys.clear(); return; }
  if (rt.webUploader && webRelayLength() > 0) void flushWebRelayLogs({ ignoreBackoff: true });
}

export function isLogUploadEnabled(): boolean { ensureHydrated(); return rt.uploadEnabled; }

export function registerWebLogUploader(
  fn: ((batch: WebRelayLogEntry[]) => Promise<WebLogUploadResult>) | null,
  opts?: { destKey?: string },
): void {
  ensureHydrated();
  const st = getStorage();
  if (!fn) {
    if (st && rt.walEntries.length > 0) compactActiveWal(st);
    rt.webUploader = null;
    rt.transportBindEpoch += 1;
    rt.webRelayQueue = [];
    rt.webRelayHead = 0;
    rt.enqueuedDedupKeys.clear();
    rt.activeDestKey = "";
    if (st) {
      const meta = readFreshJournalMeta(st);
      let mutated = false;
      for (const c of meta.chunks) if (c.uploadable && c.destKey === "") { c.uploadable = false; mutated = true; }
      if (mutated) saveJournalMeta(st, meta);
    }
    if (webUploadTimer) { clearInterval(webUploadTimer); webUploadTimer = null; }
    return;
  }
  const nextDest = typeof opts?.destKey === "string" ? opts.destKey : "";
  if (nextDest !== rt.activeDestKey) {
    if (st && rt.walEntries.length > 0) compactActiveWal(st);
    rt.activeDestKey = nextDest;
    rt.webRelayQueue = rt.webRelayQueue.slice(rt.webRelayHead).filter((it) => it.destKey === nextDest && it.bindEpoch === rt.transportBindEpoch);
    rt.webRelayHead = 0;
    rt.enqueuedDedupKeys.clear();
    for (const it of rt.webRelayQueue) rt.enqueuedDedupKeys.add(it.dedupKey);
    if (st) enqueuePersistedUploadableChunks(st, nextDest);
  }
  rt.webUploader = fn;
  rt.webActiveBatchSize = WEB_RELAY_BATCH_SIZE;
  rt.uploadUnsupported = false;
  rt.uploadBackoffUntil = 0;
  if (!webUploadTimer && typeof window !== "undefined") {
    webUploadTimer = setInterval(() => void flushWebRelayLogs(), WEB_UPLOAD_INTERVAL_MS);
    unrefTimer(webUploadTimer);
  }
  if (rt.uploadEnabled && webRelayLength() > 0) void flushWebRelayLogs({ ignoreBackoff: true });
}

export function getLogAuditSnapshot(): LogAuditSnapshot {
  ensureHydrated();
  return {
    runId: rt.runId, emittedCount: rt.emittedCount, lastEventSeq: rt.seq,
    localPersistedCount: rt.localPersistedCount, lastLocalPersistedSeq: rt.lastLocalPersistedSeq,
    localPendingCount: nativeLog.available() ? pendingLength() + rt.inFlightNativeCount : rt.localPendingRetry.length,
    localWriteFailureCount: rt.localWriteFailureCount, localRetryCount: rt.localRetryCount,
    localRotatedCount: rt.localRotatedCount, localGapCount: rt.localGapCount, storageFull: rt.storageFull,
    uploadEnabled: rt.uploadEnabled, uploadUnsupported: rt.uploadUnsupported,
    uploadEnqueuedCount: rt.uploadEnqueuedCount, uploadedCount: rt.uploadedCount,
    lastUploadedSeq: rt.lastUploadedSeq, uploadPendingCount: webRelayLength(),
    uploadRetryCount: rt.uploadRetryCount, uploadRateLimitCount: rt.uploadRateLimitCount,
    uploadGapCount: rt.uploadGapCount, gaps: rt.gaps.slice(),
  };
}

export function setLogPersistenceStorageForTest(storage: LocalLogStorageAdapter | null | undefined): void {
  customStorage = storage;
  rt.walRegistered = false;
  rt.walEntries = [];
  rt.hydratedFromStorage = false;
  rt.enqueuedDedupKeys.clear();
}

export function resetLogStateForTest(opts?: { keepStorage?: boolean; uploadEnabled?: boolean }): void {
  if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
  if (uiNotifyTimer) { clearTimeout(uiNotifyTimer); uiNotifyTimer = null; }
  if (webUploadTimer) { clearInterval(webUploadTimer); webUploadTimer = null; }
  const st = getStorage();
  if (!opts?.keepStorage && st) {
    try {
      const meta = readFreshJournalMeta(st);
      for (const c of meta.chunks) st.removeItem(`${LOCAL_CHUNK_PREFIX}${c.id}`);
      for (const wid of meta.activeWals) {
        const wm = readWalMeta(st, wid);
        if (wm) for (let i = 0; i < wm.n; i += 1) st.removeItem(`${LOCAL_WAL_PREFIX}${wid}:${i}`);
        st.removeItem(`${LOCAL_WAL_META_PREFIX}${wid}`);
      }
      st.removeItem(LOCAL_META_KEY);
      st.removeItem(LOCAL_SEQ_KEY);
      st.removeItem(LOCAL_UPLOAD_PREF_KEY);
    } catch { /* ignore */ }
  }
  rt = freshState(opts?.uploadEnabled ?? true);
  ring.fill(undefined); ringHead = 0; ringSize = 0; ringSnapshot = { entries: [] }; uiSnapshot = { entries: [] }; uiDirty = false; lastUiNotifyAt = 0;
}

export const logStore = {
  get: (): LogStoreState => materializeRingSnapshot(),
  set: (patch: Partial<LogStoreState> | ((prev: LogStoreState) => LogStoreState)): void => {
    const prev = materializeRingSnapshot();
    const next = typeof patch === "function" ? patch(prev) : patch.entries !== undefined ? { entries: patch.entries } : prev;
    if (Object.is(next, prev) || (typeof patch !== "function" && Object.is(patch.entries, prev.entries))) return;
    const bounded = next.entries.length > MAX_LOG_ENTRIES ? next.entries.slice(-MAX_LOG_ENTRIES) : next.entries.slice();
    ring.fill(undefined);
    for (let i = 0; i < bounded.length; i += 1) ring[i] = bounded[i];
    ringHead = 0; ringSize = bounded.length; ringSnapshot = { entries: bounded }; uiSnapshot = ringSnapshot; uiDirty = false;
    if (uiNotifyTimer !== null) { clearTimeout(uiNotifyTimer); uiNotifyTimer = null; }
    lastUiNotifyAt = Date.now();
    for (const l of directListeners) l();
    for (const l of uiListeners) l();
  },
  subscribe: (fn: () => void): (() => void) => { directListeners.add(fn); return () => { directListeners.delete(fn); }; },
  use: <U,>(selector: (s: LogStoreState) => U): U =>
    useSyncExternalStore(
      (onStoreChange) => {
        const wasEmpty = uiListeners.size === 0;
        uiListeners.add(onStoreChange);
        if (wasEmpty && uiDirty) { uiSnapshot = materializeRingSnapshot(); uiDirty = false; lastUiNotifyAt = Date.now(); }
        return () => { uiListeners.delete(onStoreChange); };
      },
      () => selector(uiSnapshot),
      () => selector(uiSnapshot),
    ),
};

const REDACTIONS: Array<[RegExp, string]> = [
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 ***"],
  [/\bhp_[A-Za-z0-9_-]{8,}/g, "hp_***"],
  [/\bhst_[A-Za-z0-9_-]{8,}/g, "hst_***"],
  [/\b(herdr-(?:auth|ticket)\.)[A-Za-z0-9._~+/=-]+/g, "$1***"],
  [/\bsk-ant-[A-Za-z0-9_-]{8,}/g, "sk-ant-***"],
  [/\bsk-[A-Za-z0-9_-]{8,}/g, "sk-***"],
  [/\bAIza[0-9A-Za-z_-]{16,}/g, "AIza***"],
  [/\b(?:ghp|gho|github_pat|xox[baprs])_[A-Za-z0-9_-]{8,}/g, "***"],
  [/\b((?:set-)?cookie\s*:\s*)[^\r\n]+/gim, "$1***"],
  [/([?&#](?:token|ticket|key|api_key|apikey|secret|password|code|sig|signature|auth)=)[^&\s"']+/gi, "$1***"],
  [/("?\b(?:token|ticket|deviceToken|accessToken|refreshToken|apiKey|api_key|secret|password|passwd|authorization|adminToken|cookie|cookies|pairCode|encrypted_value)"?\s*[:=]\s*"?)[^"\s,}&]{4,}/gi, "$1***"],
  [/(\/[pj]\/)[A-Za-z0-9_-]{4,}/g, "$1***"],
  [/\b[A-Z]{4}-\d{4}\b/g, "****-****"],
];
const SECRET_KEY_RE = /^(?:.*(?:token|ticket|secret|password|passwd|cookie|authorization|apikey|api_key|paircode|auth|pin).*|code)$/i;

export function redact(text: string): string {
  let out = text.replace(/(?:%252f|%2f)(?:users|home)(?:%252f|%2f)[^%/?&#\s"'`]+/gi, "~").replace(/[A-Za-z]%3a(?:%255c|%5c)users(?:%255c|%5c)[^%/?&#\s"'`]+/gi, "~").replace(/\/Users\/[^/\s"'`]+/g, "~").replace(/\/home\/[^/\s"'`]+/g, "~").replace(/[A-Za-z]:\\Users\\[^\\\s"'`]+/g, "~");
  for (const [re, rep] of REDACTIONS) out = out.replace(re, rep);
  return out;
}

export function sanitizeLogData(data: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!data) return undefined;
  const out: Record<string, unknown> = {};
  let count = 0;
  for (const [k, raw] of Object.entries(data)) {
    if (count >= 24) break;
    if (raw === undefined) continue;
    count += 1;
    if (SECRET_KEY_RE.test(k)) { out[k] = "***"; continue; }
    if (typeof raw === "string") out[k] = redact(raw).slice(0, 360);
    else if (typeof raw === "number" || typeof raw === "boolean" || raw === null) out[k] = raw;
    else { try { out[k] = redact(JSON.stringify(raw)).slice(0, 360); } catch { out[k] = redact(String(raw)).slice(0, 160); } }
  }
  return Object.keys(out).length ? out : undefined;
}

/** Bounded-concurrency Tauri disk writer: caps in-flight IPC promises at 16 while preserving lossless FIFO order. */
function flushNativeQueue(): void {
  if (rt.nativeFlushing || pendingLength() === 0) return;
  const batch = drainPending(NATIVE_WRITE_BATCH_CONCURRENCY);
  if (batch.length === 0) return;
  rt.nativeFlushing = true;
  rt.inFlightNativeCount += batch.length;
  const promises = batch.map((e) => {
    try { return Promise.resolve(nativeLog.writeLog(e.level, e.scope, e.msg, e.data)); }
    catch (err) { return Promise.reject(err); }
  });
  void Promise.allSettled(promises).then((results) => {
    rt.inFlightNativeCount = Math.max(0, rt.inFlightNativeCount - batch.length);
    const failed: LogEntry[] = [];
    for (let i = 0; i < results.length; i += 1) {
      const entry = batch[i]!;
      if (results[i]!.status === "fulfilled") {
        rt.localPersistedCount += 1;
        if (entry.id > rt.lastLocalPersistedSeq) rt.lastLocalPersistedSeq = entry.id;
      } else {
        rt.localWriteFailureCount += 1;
        failed.push(entry);
      }
    }
    if (failed.length > 0) {
      rt.localRetryCount += 1;
      requeuePendingFront(failed);
      recordGap({ stage: "local", reason: "local_write_error", count: failed.length, fromSeq: failed[0]?.id, toSeq: failed[failed.length - 1]?.id });
    }
    rt.nativeFlushing = false;
    if (failed.length === 0 && pendingLength() > 0) flushNativeQueue();
    else if (failed.length > 0 && !flushTimer) { flushTimer = setTimeout(() => flush(true), LOG_FLUSH_INTERVAL_MS); unrefTimer(flushTimer); }
  });
}

function flush(forceUi = false): void {
  if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
  rt.microtaskFlushQueued = false;
  if (nativeLog.available()) flushNativeQueue();
  else { flushLocalJournal(forceUi); void flushWebRelayLogs({ ignoreBackoff: forceUi }); }
  publishUiSnapshot(forceUi);
}

export function flushLogsNow(): void { flush(true); }

if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
  window.addEventListener("pagehide", () => flush(true));
  window.addEventListener("beforeunload", () => flush(true));
}
if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") flush(true); });
}

export function log(level: LogLevel, scope: string, msg: string, data?: Record<string, unknown>): void {
  ensureHydrated();
  const st = !nativeLog.available() ? getStorage() : null;
  const eventSeq = readNextMonotonicSeq(st);
  rt.emittedCount += 1;
  const entry: LogEntry = {
    id: eventSeq, ts: Date.now(), level, scope,
    msg: redact(msg).slice(0, MAX_LOG_MSG_CHARS),
    data: { ...(sanitizeLogData(data) ?? {}), _run: rt.runId, _seq: eventSeq },
  };
  pushRingEntry(entry);
  if (directListeners.size > 0) for (const l of directListeners) l();
  if (nativeLog.available()) {
    rt.pendingQueue.push(entry);
  } else {
    const birthUploadable = rt.uploadEnabled;
    const birthDest = rt.activeDestKey;
    if (st) {
      if (rt.localPendingRetry.length > 0) {
        rt.localPendingRetry.push({ entry, uploadable: birthUploadable, destKey: birthDest });
        flushLocalJournal(false);
      } else if (!persistOneEntry(st, entry, birthUploadable, birthDest, false)) {
        rt.localPendingRetry.push({ entry, uploadable: birthUploadable, destKey: birthDest });
      }
    }
    if (birthUploadable && !rt.uploadUnsupported) {
      const dk = entryDedupKey(entry);
      rt.enqueuedDedupKeys.add(dk);
      rt.webRelayQueue.push({ entry: toRelayEntry(entry), destKey: birthDest, bindEpoch: rt.transportBindEpoch, dedupKey: dk });
      rt.uploadEnqueuedCount += 1;
    }
  }
  if (level === "warn" || level === "error") {
    if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
    if (!rt.microtaskFlushQueued) { rt.microtaskFlushQueued = true; queueMicrotask(() => flush(false)); }
  } else if (!flushTimer && !rt.microtaskFlushQueued) {
    flushTimer = setTimeout(() => flush(true), LOG_FLUSH_INTERVAL_MS);
    unrefTimer(flushTimer);
  }
  if (level === "error") console.error(`[${scope}] ${entry.msg}`);
}

export const logger = {
  debug: (scope: string, msg: string, data?: Record<string, unknown>) => log("debug", scope, msg, data),
  info: (scope: string, msg: string, data?: Record<string, unknown>) => log("info", scope, msg, data),
  warn: (scope: string, msg: string, data?: Record<string, unknown>) => log("warn", scope, msg, data),
  error: (scope: string, msg: string, data?: Record<string, unknown>) => log("error", scope, msg, data),
};

export function logAction(scope: string, action: string, data?: Record<string, unknown>): void { log("info", scope, action, data); }

export function formatLogLine(e: LogEntry): string {
  const d = new Date(e.ts);
  const pad = (n: number, w = 2) => String(n).padStart(w, "0");
  const t = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
  const extra = e.data ? " · " + Object.entries(e.data).map(([k, v]) => `${k}=${typeof v === "string" ? v : JSON.stringify(v)}`).join(" ") : "";
  return `${t} ${e.level.toUpperCase().padEnd(5)} [${e.scope}] ${e.msg}${extra}`;
}
