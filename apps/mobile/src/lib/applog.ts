/**
 * Native mobile audit & diagnostic log pipeline with strict 4-stage separation:
 * 1. Capture (`emittedCount`, anonymous `_run` + persisted monotonic `_seq`, bounded UI display ring).
 * 2. Local durable persistence (direct rejecting AsyncStorage + read-back verification so quota errors
 *    never report false success; pre-hydration entries rebase monotonically onto persisted `_seq`).
 * 3. Optional destination-bound relay upload (`POST /v1/logs`, lossless outbound queue scoped by birth
 *    `(server, deviceId)` without tokens, 429/408/5xx/network retry, adaptive 413 batch shrinking,
 *    `200 { stored: 0 }` verification, 404 legacy server detection).
 * 4. User-disabled upload (`setAppLogUploadEnabled(false)` stops all network traffic while keeping
 *    local capture & durable persistence 100% active and permanently marking disabled-period chunks
 *    non-uploadable).
 */
import { AppState } from "react-native";
import { clipCodePoints as clip, type ClientLogEntry, type LogLevel } from "@herdr-pocket/protocol";
import * as mobileStore from "./store";
import { loadToken } from "./auth";
import { isMockServer } from "./mock";
import { resolveMobileRuntimeMetadata } from "./mobileTelemetryMeta";

const { useSettings } = mobileStore;

const DISPLAY_MAX = 1_000;
const BATCH = 200;
const EVERY_MS = 15_000;
const URGENT_DEBOUNCE_MS = 250;
/** Default defer window for post-freeze telemetry so unfreezing never triggers a second upload burst. */
export const DEFERRED_LOG_UPLOAD_MS = 1_500;
const LOCAL_JOURNAL_CHUNK_SIZE = 100;
const LOCAL_JOURNAL_MAX_CHUNKS = 60;
const MAX_AUDIT_GAPS = 64;
const LOCAL_META_KEY = "hp_mobile_audit_meta_v1";
const LOCAL_CHUNK_PREFIX = "hp_mobile_audit_chunk_v1:";
const IMMEDIATE_UPLOAD_KINDS = new Set([
  "files.preview.error",
  "files.preview.stall",
  "files.upload.error",
  "files.upload.stall",
]);

export interface MobileLogStorageAdapter {
  getItem: (key: string) => Promise<string | null>;
  setItem: (key: string, value: string) => Promise<void>;
  removeItem?: (key: string) => Promise<void>;
}

export interface MobileLogAuditGapRecord {
  ts: number;
  stage: "local" | "upload";
  reason: "local_storage_full" | "upload_rejected_4xx";
  count: number;
  fromSeq?: number;
  toSeq?: number;
  detail?: string;
}

export interface MobileLogAuditSnapshot {
  runId: string;
  emittedCount: number;
  lastEventSeq: number;
  localPersistedCount: number;
  lastLocalPersistedSeq: number;
  localPendingCount: number;
  localWriteFailureCount: number;
  localRotatedCount: number;
  localGapCount: number;
  storageFull: boolean;
  uploadEnabled: boolean;
  uploadUnsupported: boolean;
  uploadEnqueuedCount: number;
  uploadedCount: number;
  lastUploadedSeq: number;
  uploadPendingCount: number;
  uploadRetryCount: number;
  uploadRateLimitCount: number;
  uploadGapCount: number;
  gaps: readonly MobileLogAuditGapRecord[];
}

interface MobileChunkMeta {
  id: number;
  minSeq: number;
  maxSeq: number;
  count: number;
  runId: string;
  uploadable: boolean;
  destKey: string;
}

interface MobileJournalMeta {
  lastSeq: number;
  lastUploadedSeq: number;
  uploadedSeqByDest: Record<string, number>;
  nextChunkId: number;
  chunks: MobileChunkMeta[];
}

interface PendingLocalItem {
  entry: ClientLogEntry;
  uploadable: boolean;
  destKey: string;
}

interface OutboundUploadItem {
  entry: ClientLogEntry;
  destKey: string;
  dedupKey: string;
}

function mobileEntryDedupKey(entry: ClientLogEntry): string {
  const r = typeof entry.data?._run === "string" ? entry.data._run : "";
  const s = typeof entry.data?._seq === "number" ? entry.data._seq : 0;
  return r && s > 0 ? `${r}:${s}` : `${entry.ts}:${entry.kind}:${entry.msg}`;
}

function mobileDestUploadedWatermark(meta: MobileJournalMeta, destKey: string): number {
  if (Object.prototype.hasOwnProperty.call(meta.uploadedSeqByDest, destKey)) {
    return meta.uploadedSeqByDest[destKey]!;
  }
  return destKey === "" ? meta.lastUploadedSeq : 0;
}

function createRunId(): string {
  const rand = Math.floor(Math.random() * 0xffffff)
    .toString(36)
    .padStart(5, "0");
  return `rm_${Date.now().toString(36)}_${rand}`;
}

let runId = createRunId();
let seq = 0;

// Stage 1: Bounded display ring (NEVER coupled to outbound delivery or local persistence).
const displayRing: ClientLogEntry[] = [];
// Stage 2: Local durable chunked journal buffer.
let customStorage: MobileLogStorageAdapter | null | undefined = undefined;
let cachedDefaultStorage: MobileLogStorageAdapter | null | undefined = undefined;
let localBuffer: PendingLocalItem[] = [];
let localMeta: MobileJournalMeta | null = null;
let localFlushing = false;
let localFlushAgain = false;
// Stage 3 & 4: Destination-bound lossless outbound upload queue + user upload preference.
let outboundQueue: OutboundUploadItem[] = [];
const enqueuedDedupKeys = new Set<string>();
let uploadEnabled = true;
let started = false;
let uploading = false;
let drainAgain = false;
let urgentTimer: ReturnType<typeof setTimeout> | null = null;
let deferredTimer: ReturnType<typeof setTimeout> | null = null;
/** An older relay without /v1/logs: stop trying until the app restarts or destination changes. */
let unsupported = false;
let activeDestSeen = "";
let activeBatchSize = BATCH;

// Dual-channel reconciliation counters.
let emittedCount = 0;
let localPersistedCount = 0;
let lastLocalPersistedSeq = 0;
let localWriteFailureCount = 0;
let localRotatedCount = 0;
let localGapCount = 0;
let storageFull = false;
let uploadEnqueuedCount = 0;
let uploadedCount = 0;
let lastUploadedSeq = 0;
let uploadRetryCount = 0;
let uploadRateLimitCount = 0;
let uploadGapCount = 0;
const auditGaps: MobileLogAuditGapRecord[] = [];

function currentDestKey(): string {
  const settings = useSettings.getState() as { server?: string; deviceId?: string } | undefined;
  const server = (settings?.server ?? "").trim().replace(/\/+$/, "");
  const deviceId = (settings?.deviceId ?? "").trim();
  return `${server}|${deviceId}`;
}

function resolveDefaultStorage(): MobileLogStorageAdapter | null {
  if (cachedDefaultStorage !== undefined) return cachedDefaultStorage;
  try {
    // Prefer direct AsyncStorage so SQLite/CursorWindow quota errors reject instead of being
    // silently swallowed by safeAsyncStorage (which is designed only for UI Zustand prefs).
    const mod = require("@react-native-async-storage/async-storage") as
      | { default?: MobileLogStorageAdapter }
      | MobileLogStorageAdapter
      | undefined;
    const raw = (mod && "default" in mod && mod.default ? mod.default : mod) as MobileLogStorageAdapter | undefined;
    if (raw && typeof raw.getItem === "function" && typeof raw.setItem === "function") {
      cachedDefaultStorage = raw;
      return cachedDefaultStorage;
    }
  } catch {
    // Optional in isolated VM tests without AsyncStorage stub.
  }
  const fallback = (mobileStore as unknown as { safeAsyncStorage?: MobileLogStorageAdapter }).safeAsyncStorage;
  if (fallback && typeof fallback.getItem === "function" && typeof fallback.setItem === "function") {
    cachedDefaultStorage = fallback;
    return cachedDefaultStorage;
  }
  cachedDefaultStorage = null;
  return null;
}

function getStorage(): MobileLogStorageAdapter | null {
  if (customStorage !== undefined) return customStorage;
  return resolveDefaultStorage();
}

function recordGap(gap: Omit<MobileLogAuditGapRecord, "ts">): void {
  auditGaps.push({ ts: Date.now(), ...gap });
  if (auditGaps.length > MAX_AUDIT_GAPS) {
    auditGaps.splice(0, auditGaps.length - MAX_AUDIT_GAPS);
  }
}

function isEffectiveUploadEnabled(): boolean {
  if (!uploadEnabled) return false;
  const settings = useSettings.getState() as { logUploadEnabled?: boolean } | undefined;
  if (settings && settings.logUploadEnabled === false) return false;
  return true;
}

function unrefTimer(timer: ReturnType<typeof setTimeout>): void {
  if (typeof timer === "object" && timer !== null && "unref" in timer) {
    (timer as { unref: () => void }).unref();
  }
}

function scheduleUrgentUpload(): void {
  if (unsupported || !isEffectiveUploadEnabled()) return;
  if (uploading) {
    drainAgain = true;
    return;
  }
  if (urgentTimer !== null) return;
  urgentTimer = setTimeout(() => {
    urgentTimer = null;
    void uploadAppLog();
  }, URGENT_DEBOUNCE_MS);
  unrefTimer(urgentTimer);
}

function scheduleDeferredUpload(delayMs: number = DEFERRED_LOG_UPLOAD_MS): void {
  if (unsupported || !isEffectiveUploadEnabled()) return;
  if (uploading) {
    drainAgain = true;
    return;
  }
  if (urgentTimer !== null || deferredTimer !== null) return;
  deferredTimer = setTimeout(() => {
    deferredTimer = null;
    void uploadAppLog();
  }, Math.max(50, delayMs));
  unrefTimer(deferredTimer);
}

function redact(s: string): string {
  return s
    .replace(/\/Users\/[^/\s"'`]+/g, "~")
    .replace(/\/home\/[^/\s"'`]+/g, "~")
    .replace(/[A-Za-z]:\\Users\\[^\\\s"'`]+/g, "~")
    .replace(/%2FUsers%2F[^%\s"'`&/]+/gi, "~")
    .replace(/%2Fhome%2F[^%\s"'`&/]+/gi, "~")
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 ***")
    .replace(/\bhp_[A-Za-z0-9_-]{8,}/g, "hp_***")
    .replace(/\bhst_[A-Za-z0-9_-]{8,}/g, "hst_***")
    .replace(/\bherdr-(?:auth|ticket)\.[A-Za-z0-9._~+/=-]{4,}/gi, "herdr-***")
    .replace(/\bsk-(?:ant-)?[A-Za-z0-9_-]{8,}/g, "sk-***")
    .replace(/\bAIza[0-9A-Za-z_-]{16,}/g, "AIza***")
    .replace(/\b(?:ghp|gho|github_pat|xox[baprs])_[A-Za-z0-9_-]{8,}/g, "***")
    .replace(/([?&](?:token|ticket|key|api_key|apikey|secret|password|auth)=)[^&\s"']+/gi, "$1***");
}

/**
 * Rebases any un-persisted entries captured during hot boot before hydration completed so their
 * `_seq` is strictly greater than the previously persisted `meta.lastSeq`.
 */
function rebasePreHydrationEntries(persistedLastSeq: number): void {
  if (persistedLastSeq <= 0) return;
  if (seq < persistedLastSeq) seq = persistedLastSeq;
  for (const item of localBuffer) {
    const data = item.entry.data;
    const cur = typeof data?._seq === "number" ? data._seq : 0;
    if (data && cur > 0 && cur <= persistedLastSeq) {
      seq += 1;
      data._seq = seq;
    }
  }
}

async function ensureLocalMeta(st: MobileLogStorageAdapter): Promise<MobileJournalMeta> {
  if (localMeta) return localMeta;
  try {
    const raw = await st.getItem(LOCAL_META_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<MobileJournalMeta>;
      if (parsed && typeof parsed === "object") {
        const chunks: MobileChunkMeta[] = Array.isArray(parsed.chunks)
          ? parsed.chunks.map((c) => ({
              id: typeof c.id === "number" ? c.id : 1,
              minSeq: typeof c.minSeq === "number" ? c.minSeq : 0,
              maxSeq: typeof c.maxSeq === "number" ? c.maxSeq : 0,
              count: typeof c.count === "number" ? c.count : 0,
              runId: typeof c.runId === "string" ? c.runId : "",
              uploadable: c.uploadable === true,
              destKey: typeof c.destKey === "string" ? c.destKey : "",
            }))
          : [];
        const uploadedSeqByDest: Record<string, number> = {};
        if (parsed.uploadedSeqByDest && typeof parsed.uploadedSeqByDest === "object") {
          for (const [k, v] of Object.entries(parsed.uploadedSeqByDest)) {
            if (typeof v === "number" && Number.isFinite(v) && v >= 0) uploadedSeqByDest[k] = Math.floor(v);
          }
        }
        localMeta = {
          lastSeq: typeof parsed.lastSeq === "number" && parsed.lastSeq > 0 ? Math.floor(parsed.lastSeq) : 0,
          lastUploadedSeq:
            typeof parsed.lastUploadedSeq === "number" && parsed.lastUploadedSeq > 0
              ? Math.floor(parsed.lastUploadedSeq)
              : 0,
          uploadedSeqByDest,
          nextChunkId:
            typeof parsed.nextChunkId === "number" && parsed.nextChunkId >= 1 ? Math.floor(parsed.nextChunkId) : 1,
          chunks,
        };
        rebasePreHydrationEntries(localMeta.lastSeq);
        return localMeta;
      }
    }
  } catch {
    // ignore corrupt meta
  }
  localMeta = { lastSeq: 0, lastUploadedSeq: 0, uploadedSeqByDest: {}, nextChunkId: 1, chunks: [] };
  return localMeta;
}

async function verifiedSetItem(st: MobileLogStorageAdapter, key: string, payload: string): Promise<boolean> {
  try {
    await st.setItem(key, payload);
    const verified = await st.getItem(key);
    return verified === payload;
  } catch {
    return false;
  }
}

/** Flushes buffered local audit entries to durable AsyncStorage with honest quota-full verification. */
export async function flushAppLogLocalJournal(): Promise<void> {
  const st = getStorage();
  if (!st || localBuffer.length === 0) return;
  if (localFlushing) {
    localFlushAgain = true;
    return;
  }
  localFlushing = true;
  localFlushAgain = false;
  try {
    while (localBuffer.length > 0) {
      const meta = await ensureLocalMeta(st);
      const first = localBuffer[0]!;
      let takeCount = 1;
      while (
        takeCount < LOCAL_JOURNAL_CHUNK_SIZE &&
        takeCount < localBuffer.length &&
        localBuffer[takeCount]!.uploadable === first.uploadable &&
        localBuffer[takeCount]!.destKey === first.destKey
      ) {
        takeCount += 1;
      }
      const batchItems = localBuffer.slice(0, takeCount);
      const batch = batchItems.map((it) => it.entry);
      const chunkId = meta.nextChunkId;
      const chunkKey = `${LOCAL_CHUNK_PREFIX}${chunkId}`;
      const payload = JSON.stringify(batch);

      let written = await verifiedSetItem(st, chunkKey, payload);
      while (!written && meta.chunks.length > 0) {
        const evictIdx = meta.chunks.findIndex((c) => !c.uploadable || c.maxSeq <= mobileDestUploadedWatermark(meta, c.destKey));
        if (evictIdx < 0) break;
        const evicted = meta.chunks.splice(evictIdx, 1)[0]!;
        if (st.removeItem) await st.removeItem(`${LOCAL_CHUNK_PREFIX}${evicted.id}`).catch(() => {});
        localRotatedCount += evicted.count;
        written = await verifiedSetItem(st, chunkKey, payload);
      }
      if (!written) {
        storageFull = true;
        localWriteFailureCount += 1;
        localGapCount += batch.length;
        const firstSeq = typeof batch[0]?.data?._seq === "number" ? batch[0].data._seq : undefined;
        const lastSeq = typeof batch[batch.length - 1]?.data?._seq === "number" ? (batch[batch.length - 1]!.data!._seq as number) : undefined;
        recordGap({
          stage: "local",
          reason: "local_storage_full",
          count: batch.length,
          fromSeq: firstSeq,
          toSeq: lastSeq,
          detail: "mobile_async_storage_full",
        });
        break;
      }

      const minSeq = typeof batch[0]?.data?._seq === "number" ? batch[0].data._seq : 0;
      const maxSeq = typeof batch[batch.length - 1]?.data?._seq === "number" ? (batch[batch.length - 1]!.data!._seq as number) : 0;
      meta.nextChunkId = chunkId + 1;
      meta.chunks.push({
        id: chunkId,
        minSeq,
        maxSeq,
        count: batch.length,
        runId,
        uploadable: first.uploadable,
        destKey: first.destKey,
      });
      meta.lastSeq = Math.max(meta.lastSeq, maxSeq);
      while (meta.chunks.length > LOCAL_JOURNAL_MAX_CHUNKS) {
        const oldest = meta.chunks[0]!;
        if (oldest.uploadable && oldest.maxSeq > mobileDestUploadedWatermark(meta, oldest.destKey)) break;
        meta.chunks.shift();
        if (st.removeItem) await st.removeItem(`${LOCAL_CHUNK_PREFIX}${oldest.id}`).catch(() => {});
        localRotatedCount += oldest.count;
      }
      const metaSaved = await verifiedSetItem(st, LOCAL_META_KEY, JSON.stringify(meta));
      if (!metaSaved) {
        if (st.removeItem) await st.removeItem(chunkKey).catch(() => {});
        meta.chunks.pop();
        storageFull = true;
        localWriteFailureCount += 1;
        localGapCount += batch.length;
        recordGap({
          stage: "local",
          reason: "local_storage_full",
          count: batch.length,
          fromSeq: minSeq || undefined,
          toSeq: maxSeq || undefined,
          detail: "mobile_meta_write_failed",
        });
        break;
      }
      storageFull = false;
      localBuffer.splice(0, batchItems.length);
      localPersistedCount += batch.length;
      if (maxSeq > lastLocalPersistedSeq) lastLocalPersistedSeq = maxSeq;
    }
  } finally {
    localFlushing = false;
    if (localFlushAgain && !storageFull && localBuffer.length > 0) {
      localFlushAgain = false;
      void flushAppLogLocalJournal();
    }
  }
}

/** Hydrates persisted monotonic sequence and any unsent local audit records for the matching destination. */
export async function hydrateAppLogFromStorage(): Promise<ClientLogEntry[]> {
  const st = getStorage();
  if (!st) return [];
  const meta = await ensureLocalMeta(st);
  rebasePreHydrationEntries(meta.lastSeq);
  const activeDest = currentDestKey();
  const watermark = mobileDestUploadedWatermark(meta, activeDest);
  if (watermark > lastUploadedSeq) lastUploadedSeq = watermark;
  const persisted: ClientLogEntry[] = [];
  const recoveredToPrepend: OutboundUploadItem[] = [];
  for (const c of meta.chunks) {
    try {
      const raw = await st.getItem(`${LOCAL_CHUNK_PREFIX}${c.id}`);
      if (!raw) continue;
      const parsed = JSON.parse(raw) as ClientLogEntry[];
      if (!Array.isArray(parsed)) continue;
      for (const item of parsed) {
        persisted.push(item);
        const itemSeq = typeof item.data?._seq === "number" ? item.data._seq : 0;
        if (isEffectiveUploadEnabled() && c.uploadable && c.destKey === activeDest && itemSeq > watermark) {
          const dk = mobileEntryDedupKey(item);
          if (!enqueuedDedupKeys.has(dk)) {
            enqueuedDedupKeys.add(dk);
            recoveredToPrepend.push({ entry: item, destKey: c.destKey, dedupKey: dk });
            uploadEnqueuedCount += 1;
          }
        }
      }
    } catch {
      // skip corrupt chunk
    }
  }
  if (recoveredToPrepend.length > 0) {
    recoveredToPrepend.sort((a, b) => Number(a.entry.data?._seq ?? 0) - Number(b.entry.data?._seq ?? 0));
    outboundQueue = [...recoveredToPrepend, ...outboundQueue];
  }
  return persisted;
}

/** One line for the local durable audit log & optional destination-bound relay upload. */
export function applog(
  level: LogLevel,
  kind: string,
  msg: string,
  data?: Record<string, unknown>,
  opts?: { deferUploadMs?: number },
): void {
  const eventSeq = ++seq;
  emittedCount += 1;
  const packed: Record<string, unknown> = {};
  if (data) {
    for (const [k, v] of Object.entries(data)) {
      if (v === undefined) continue;
      packed[k] = typeof v === "string" ? clip(redact(v), 500) : v;
    }
  }
  packed._run = runId;
  packed._seq = eventSeq;
  const entry: ClientLogEntry = {
    ts: Date.now(),
    level,
    kind,
    msg: clip(redact(msg.replace(/\s+/g, " ").trim()), 500),
    data: packed,
  };
  const birthUploadable = isEffectiveUploadEnabled();
  const birthDest = currentDestKey();
  displayRing.push(entry);
  if (displayRing.length > DISPLAY_MAX) displayRing.splice(0, displayRing.length - DISPLAY_MAX);
  if (getStorage()) {
    localBuffer.push({ entry, uploadable: birthUploadable, destKey: birthDest });
    if (localBuffer.length >= LOCAL_JOURNAL_CHUNK_SIZE || level === "warn" || level === "error") {
      void flushAppLogLocalJournal();
    }
  }
  if (birthUploadable && !unsupported) {
    const dk = mobileEntryDedupKey(entry);
    enqueuedDedupKeys.add(dk);
    outboundQueue.push({ entry, destKey: birthDest, dedupKey: dk });
    uploadEnqueuedCount += 1;
  }
  if (typeof opts?.deferUploadMs === "number" && opts.deferUploadMs > 0) {
    scheduleDeferredUpload(opts.deferUploadMs);
    return;
  }
  if (IMMEDIATE_UPLOAD_KINDS.has(kind) || level === "warn" || level === "error") {
    if (level === "error" || IMMEDIATE_UPLOAD_KINDS.has(kind)) void uploadAppLog();
    else scheduleUrgentUpload();
  }
}

export function setAppLogUploadEnabled(enabled: boolean): void {
  uploadEnabled = Boolean(enabled);
  if (!uploadEnabled) {
    outboundQueue = [];
    enqueuedDedupKeys.clear();
    if (urgentTimer !== null) {
      clearTimeout(urgentTimer);
      urgentTimer = null;
    }
    if (deferredTimer !== null) {
      clearTimeout(deferredTimer);
      deferredTimer = null;
    }
  }
}

export function setAppLogStorageForTest(storage: MobileLogStorageAdapter | null | undefined): void {
  customStorage = storage;
  localMeta = null;
}

export function getAppLogAuditSnapshot(): MobileLogAuditSnapshot {
  return {
    runId,
    emittedCount,
    lastEventSeq: seq,
    localPersistedCount,
    lastLocalPersistedSeq,
    localPendingCount: localBuffer.length,
    localWriteFailureCount,
    localRotatedCount,
    localGapCount,
    storageFull,
    uploadEnabled: isEffectiveUploadEnabled(),
    uploadUnsupported: unsupported,
    uploadEnqueuedCount,
    uploadedCount,
    lastUploadedSeq,
    uploadPendingCount: outboundQueue.length,
    uploadRetryCount,
    uploadRateLimitCount,
    uploadGapCount,
    gaps: auditGaps.slice(),
  };
}

export function resetAppLogForTest(opts?: { uploadEnabled?: boolean }): void {
  displayRing.length = 0;
  outboundQueue = [];
  enqueuedDedupKeys.clear();
  localBuffer = [];
  localMeta = null;
  localFlushing = false;
  localFlushAgain = false;
  if (urgentTimer !== null) {
    clearTimeout(urgentTimer);
    urgentTimer = null;
  }
  if (deferredTimer !== null) {
    clearTimeout(deferredTimer);
    deferredTimer = null;
  }
  runId = createRunId();
  seq = 0;
  uploading = false;
  drainAgain = false;
  unsupported = false;
  activeDestSeen = "";
  activeBatchSize = BATCH;
  uploadEnabled = opts?.uploadEnabled ?? true;
  emittedCount = 0;
  localPersistedCount = 0;
  lastLocalPersistedSeq = 0;
  localWriteFailureCount = 0;
  localRotatedCount = 0;
  localGapCount = 0;
  storageFull = false;
  uploadEnqueuedCount = 0;
  uploadedCount = 0;
  lastUploadedSeq = 0;
  uploadRetryCount = 0;
  uploadRateLimitCount = 0;
  uploadGapCount = 0;
  auditGaps.length = 0;
}

export function getAppLogRingForTest(): readonly ClientLogEntry[] {
  return displayRing;
}

/** Sends outbound entries matching the active `(server, deviceId)` destination; never sends across servers/devices. */
export async function uploadAppLog(): Promise<void> {
  if (urgentTimer !== null) {
    clearTimeout(urgentTimer);
    urgentTimer = null;
  }
  if (deferredTimer !== null) {
    clearTimeout(deferredTimer);
    deferredTimer = null;
  }
  await flushAppLogLocalJournal();
  const server = useSettings.getState().server ?? "";
  const activeDest = currentDestKey();
  if (activeDest && activeDest !== activeDestSeen) {
    activeDestSeen = activeDest;
    unsupported = false;
    activeBatchSize = BATCH;
  }
  // Drop stale-destination entries from the live outbound queue (they stay safely in the local journal).
  outboundQueue = outboundQueue.filter((it) => it.destKey === activeDest);
  if (!isEffectiveUploadEnabled() || unsupported || !outboundQueue.length) return;
  if (uploading) {
    drainAgain = true;
    return;
  }
  if (!server || isMockServer(server)) {
    return;
  }
  uploading = true;
  drainAgain = false;
  let shouldContinue = false;
  const batchItems = outboundQueue.splice(0, activeBatchSize);
  const batch = batchItems.map((it) => it.entry);
  try {
    const token = await loadToken();
    if (!token) {
      outboundQueue.unshift(...batchItems);
      return;
    }
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), 15_000);
    try {
      const res = await fetch(`${server}/v1/logs`, {
        method: "POST",
        signal: abort.signal,
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({ entries: batch }),
      });
      if (currentDestKey() !== activeDest) {
        return;
      }
      if (res.status === 404) {
        unsupported = true;
        outboundQueue.unshift(...batchItems);
      } else if (res.status === 413 && batchItems.length > 1) {
        activeBatchSize = Math.max(1, Math.floor(batchItems.length / 2));
        outboundQueue.unshift(...batchItems);
        uploadRetryCount += 1;
        shouldContinue = true;
      } else if (res.status === 429 || res.status === 408 || res.status === 401 || res.status === 403 || res.status >= 500) {
        if (res.status === 429) uploadRateLimitCount += 1;
        uploadRetryCount += 1;
        outboundQueue.unshift(...batchItems);
      } else if (res.ok) {
        let storedCount = batchItems.length;
        let explicitFailure = false;
        if (typeof (res as { json?: () => Promise<unknown> }).json === "function") {
          try {
            const body = (await res.json()) as { ok?: unknown; stored?: unknown } | null;
            if (body && typeof body === "object") {
              if (body.ok === false) explicitFailure = true;
              if (typeof body.stored === "number" && Number.isFinite(body.stored)) {
                storedCount = Math.max(0, Math.floor(body.stored));
              }
            }
          } catch {
            // Minimal 200 without JSON body: keep default batch length for legacy proxies.
          }
        }
        if (explicitFailure || (batchItems.length > 0 && storedCount === 0)) {
          uploadRetryCount += 1;
          outboundQueue.unshift(...batchItems);
        } else {
          const acceptedCount = Math.min(batchItems.length, storedCount);
          const accepted = batchItems.slice(0, acceptedCount);
          const unstored = batchItems.slice(acceptedCount);
          uploadedCount += accepted.length;
          let maxAckSeq = 0;
          for (const item of accepted) {
            const itemSeq = typeof item.entry.data?._seq === "number" ? item.entry.data._seq : 0;
            if (itemSeq > maxAckSeq) maxAckSeq = itemSeq;
          }
          if (maxAckSeq > lastUploadedSeq) lastUploadedSeq = maxAckSeq;
          if (unstored.length > 0) {
            uploadRetryCount += 1;
            outboundQueue.unshift(...unstored);
          } else {
            shouldContinue = true;
          }
          const st = getStorage();
          if (st && localMeta && maxAckSeq > 0) {
            const prevWm = mobileDestUploadedWatermark(localMeta, activeDest);
            localMeta.uploadedSeqByDest[activeDest] = Math.max(prevWm, maxAckSeq);
            if (activeDest === "") localMeta.lastUploadedSeq = Math.max(localMeta.lastUploadedSeq, maxAckSeq);
            await st.setItem(LOCAL_META_KEY, JSON.stringify(localMeta)).catch(() => {});
          }
        }
      } else {
        uploadGapCount += batchItems.length;
        recordGap({
          stage: "upload",
          reason: "upload_rejected_4xx",
          count: batchItems.length,
          detail: `http_${res.status}`,
        });
      }
    } finally {
      clearTimeout(timer);
    }
  } catch {
    uploadRetryCount += 1;
    outboundQueue.unshift(...batchItems);
  } finally {
    uploading = false;
    if (shouldContinue && !unsupported && isEffectiveUploadEnabled() && (drainAgain || outboundQueue.length > 0)) {
      drainAgain = false;
      void uploadAppLog();
    }
  }
}

/** Starts the periodic flush, background flush, and JS error hook. Safe to call twice. */
export function startAppLog(): void {
  if (started) return;
  started = true;
  void hydrateAppLogFromStorage();
  setInterval(() => void uploadAppLog(), EVERY_MS);
  AppState.addEventListener("change", (s) => {
    applog("info", "app", `app ${s}`);
    if (s === "background" || s === "inactive") {
      void flushAppLogLocalJournal();
      void uploadAppLog();
    }
  });
  const g = globalThis as unknown as {
    ErrorUtils?: {
      getGlobalHandler(): (e: unknown, fatal?: boolean) => void;
      setGlobalHandler(h: (e: unknown, fatal?: boolean) => void): void;
    };
  };
  const previous = g.ErrorUtils?.getGlobalHandler();
  g.ErrorUtils?.setGlobalHandler((e, fatal) => {
    const err = e as { message?: string; stack?: string } | undefined;
    const meta = resolveMobileRuntimeMetadata();
    applog(fatal ? "error" : "warn", "js", `${fatal ? "fatal: " : ""}${err?.message ?? String(e)}`, {
      stack: err?.stack ? clip(err.stack, 600) : undefined, platform: meta.platform, appVersion: meta.appVersion, fatal: Boolean(fatal),
    });
    void flushAppLogLocalJournal();
    void uploadAppLog();
    previous?.(e, fatal);
  });
  const bootMeta = resolveMobileRuntimeMetadata();
  applog("info", "app", "app started", { platform: bootMeta.platform, appVersion: bootMeta.appVersion });
}
