import { createHash } from "node:crypto";
import type {
  AssistantMediaAssetRecord,
  AssistantPluginContext,
  AssistantPluginToolExecutionResult,
} from "../../../packages/protocol/src/public/plugin-sdk.ts";

const PLUGIN_EXEC_META_SYMBOL = Symbol.for("atmamis.pluginExecMeta.v1");
const MAX_LEDGER_ENTRIES = 256;

export interface VideoPluginExecMeta {
  runtimeToken: object;
  turnId?: string;
  signal?: AbortSignal;
  strictMediaDelivery?: boolean;
  imageAutoBlockedByPolicy?: boolean;
  userQuery?: string;
  currentTurnImageAttachmentIds?: readonly string[];
  onJobObserved?: (job: {
    pluginId: string;
    toolName: string;
    jobId: string;
    status: string;
    turnId?: string;
    aborted?: boolean;
  }) => void;
  onTurnRefusal?: (refusal: {
    pluginId: string;
    code: string;
    message: string;
    turnId?: string;
  }) => void;
}

export interface VideoSubmittedRecord {
  jobId: string;
  status: string;
  mode: string;
  model: string;
  apiFlavor: string;
  durationSec: number;
  aspectRatio: string;
  firstFrameAssetId?: string;
  lastFrameAssetId?: string;
  immediateAsset?: AssistantMediaAssetRecord;
  deliveredTurns: Set<string>;
}

type SubmitSlot =
  | { state: "in_flight"; idempotencyKey: string; promise: Promise<AssistantPluginToolExecutionResult> }
  | { state: "submitted"; idempotencyKey: string; record: VideoSubmittedRecord }
  | { state: "ambiguous_timeout"; idempotencyKey: string; errorMessage: string };

interface CompletedJobRecord {
  asset: AssistantMediaAssetRecord;
  apiFlavor?: string;
  durationSec?: number;
  deliveredTurns: Set<string>;
}

export interface TurnKeyframesRejection {
  firstFrameAssetId?: string;
  lastFrameAssetId: string;
  reason: string;
}

export interface VideoJobLedger {
  submitsByTurnKey: Map<string, SubmitSlot>;
  completedByJobKey: Map<string, CompletedJobRecord>;
  inFlightPolls: Map<string, Promise<AssistantPluginToolExecutionResult>>;
  rejectedKeyframesByTurn: Map<string, TurnKeyframesRejection>;
}

const ledgersByRuntime = new WeakMap<object, VideoJobLedger>();
const fallbackToken = {};

export function getVideoExecMeta(ctx: AssistantPluginContext): VideoPluginExecMeta | undefined {
  const raw = (ctx as unknown as Record<symbol, unknown>)[PLUGIN_EXEC_META_SYMBOL];
  if (!raw || typeof raw !== "object") return undefined;
  return raw as VideoPluginExecMeta;
}

export function getVideoLedger(ctx: AssistantPluginContext): VideoJobLedger {
  const token = getVideoExecMeta(ctx)?.runtimeToken ?? fallbackToken;
  let ledger = ledgersByRuntime.get(token);
  if (!ledger) {
    ledger = {
      submitsByTurnKey: new Map(),
      completedByJobKey: new Map(),
      inFlightPolls: new Map(),
      rejectedKeyframesByTurn: new Map(),
    };
    ledgersByRuntime.set(token, ledger);
  }
  return ledger;
}

export function markTurnKeyframesRejected(
  ledger: VideoJobLedger,
  turnId: string | undefined,
  info: TurnKeyframesRejection,
): void {
  if (!turnId) return;
  setBounded(ledger.rejectedKeyframesByTurn, turnId, info);
}

export function getTurnKeyframesRejection(
  ledger: VideoJobLedger,
  turnId: string | undefined,
): TurnKeyframesRejection | undefined {
  if (!turnId) return undefined;
  return ledger.rejectedKeyframesByTurn.get(turnId);
}

/**
 * Narrow same-turn intent check for when a user explicitly uploaded a single photo in THIS turn
 * and asked to use that uploaded photo as the video / first frame, preventing silent text2video downgrade.
 */
export function hasExplicitUploadedPhotoVideoIntent(userQuery: string | undefined): boolean {
  const text = (userQuery ?? "").trim().replace(/\s+/gu, " ");
  if (!text) return false;
  if (/(?:不要用|不用|别用|无需用)(?:这(?:张|幅)|原|上传|附带).*(?:图|照片)/u.test(text)) return false;
  return (
    /(?:这(?:幅|张|个)|原图|我拍|拍了|所拍|上传|附带).*(?:图|照片|原图|首帧|第一帧)/u.test(text) ||
    /(?:首帧|第一帧).*(?:原图|图|照片|我的)/u.test(text) ||
    /\b(?:this|my|attached|uploaded)\s+(?:photo|image|picture)\b.*\b(?:video|first\s+frame|animate)\b/iu.test(text)
  );
}

function setBounded<K, V>(map: Map<K, V>, key: K, value: V): void {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > MAX_LEDGER_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

export function buildVideoSubmitFingerprint(params: {
  turnId?: string;
  provider: string;
  apiRoot: string;
  model: string;
  mode: string;
  prompt: string;
  durationSec: number;
  aspectRatio: string;
  firstFrameAssetId?: string;
  lastFrameAssetId?: string;
}): { turnScopedKey: string | null; idempotencyKey: string } {
  const normalizedPrompt = params.prompt.trim().replace(/\s+/g, " ");
  const canonical = JSON.stringify([
    params.turnId ?? "direct",
    params.provider,
    params.apiRoot,
    params.model,
    params.mode,
    normalizedPrompt,
    params.durationSec,
    params.aspectRatio,
    params.firstFrameAssetId ?? "",
    params.lastFrameAssetId ?? "",
  ]);
  const digest = createHash("sha256").update(canonical).digest("hex");
  return {
    turnScopedKey: params.turnId ? `${params.turnId}:${digest.slice(0, 32)}` : null,
    idempotencyKey: `atmamis-vid-${digest.slice(0, 32)}`,
  };
}

export function buildVideoJobCacheKey(provider: string, apiRoot: string, jobId: string): string {
  return `${provider}|${apiRoot}|${jobId}`;
}

export function isAmbiguousTransportFailure(err: unknown): boolean {
  if (err && typeof err === "object") {
    const name = String((err as { name?: unknown }).name ?? "");
    if (name === "TimeoutError" || name === "AbortError") return true;
  }
  const msg = err instanceof Error ? err.message : String(err ?? "");
  return /TimeoutError|timed?\s*out|超时|ECONNRESET|ETIMEDOUT|EPIPE|socket hang up|HTTP 50[234]\b/i.test(msg);
}

export function buildReusedSubmitResult(
  rec: VideoSubmittedRecord,
  turnId?: string,
): AssistantPluginToolExecutionResult {
  const alreadyDelivered = Boolean(turnId && rec.deliveredTurns.has(turnId));
  const includeMedia = Boolean(rec.immediateAsset && !alreadyDelivered);
  if (includeMedia && turnId) rec.deliveredTurns.add(turnId);

  return {
    out: JSON.stringify({
      ok: true,
      jobId: rec.jobId,
      status: rec.status,
      mode: rec.mode,
      apiFlavor: rec.apiFlavor,
      durationSec: rec.durationSec,
      aspectRatio: rec.aspectRatio,
      reused: true,
      ...(rec.firstFrameAssetId ? { firstFrameAssetId: rec.firstFrameAssetId } : {}),
      ...(rec.lastFrameAssetId ? { lastFrameAssetId: rec.lastFrameAssetId } : {}),
      ...(rec.immediateAsset ? { assetId: rec.immediateAsset.assetId, url: rec.immediateAsset.url } : {}),
    }),
    step: `已复用本轮已提交的视频任务 ${rec.jobId}（避免重复提交）`,
    data: {
      jobId: rec.jobId,
      status: rec.status,
      mode: rec.mode,
      model: rec.model,
      apiFlavor: rec.apiFlavor,
      reused: true,
      ...(rec.firstFrameAssetId ? { firstFrameAssetId: rec.firstFrameAssetId } : {}),
      ...(rec.lastFrameAssetId ? { lastFrameAssetId: rec.lastFrameAssetId } : {}),
      ...(rec.immediateAsset ? { assetId: rec.immediateAsset.assetId, url: rec.immediateAsset.url } : {}),
    },
    ...(includeMedia && rec.immediateAsset ? { media: [rec.immediateAsset] } : {}),
  };
}

export function getSubmitSlot(ledger: VideoJobLedger, turnScopedKey: string | null): SubmitSlot | undefined {
  if (!turnScopedKey) return undefined;
  return ledger.submitsByTurnKey.get(turnScopedKey);
}

export function setSubmitSlot(ledger: VideoJobLedger, turnScopedKey: string | null, slot: SubmitSlot): void {
  if (!turnScopedKey) return;
  setBounded(ledger.submitsByTurnKey, turnScopedKey, slot);
}

export function clearSubmitSlot(ledger: VideoJobLedger, turnScopedKey: string | null): void {
  if (!turnScopedKey) return;
  ledger.submitsByTurnKey.delete(turnScopedKey);
}

export function rememberCompletedJob(
  ledger: VideoJobLedger,
  jobKey: string,
  asset: AssistantMediaAssetRecord,
  meta: { apiFlavor?: string; durationSec?: number; turnId?: string },
): void {
  const existing = ledger.completedByJobKey.get(jobKey);
  const deliveredTurns = existing?.deliveredTurns ?? new Set<string>();
  if (meta.turnId) deliveredTurns.add(meta.turnId);
  setBounded(ledger.completedByJobKey, jobKey, {
    asset,
    apiFlavor: meta.apiFlavor ?? existing?.apiFlavor,
    durationSec: meta.durationSec ?? existing?.durationSec,
    deliveredTurns,
  });
}

export async function findReusableCompletedJob(
  ledger: VideoJobLedger,
  jobKey: string,
  jobId: string,
  ctx: AssistantPluginContext,
): Promise<CompletedJobRecord | null> {
  const cached = ledger.completedByJobKey.get(jobKey);
  if (cached) {
    const exists = await ctx.getMediaAsset(cached.asset.assetId);
    if (exists) return cached;
    ledger.completedByJobKey.delete(jobKey);
  }
  // Cross-restart fallback: inspect persisted media metadata for the same jobId.
  const assets = await ctx.listMediaAssets({ kind: "video", limit: 100 });
  const match = assets.find((a) => a.metadata?.jobId === jobId);
  if (!match) return null;
  const exists = await ctx.getMediaAsset(match.assetId);
  if (!exists) return null;
  const recovered: CompletedJobRecord = {
    asset: match,
    apiFlavor: typeof match.metadata?.apiFlavor === "string" ? match.metadata.apiFlavor : undefined,
    durationSec: match.durationSec,
    deliveredTurns: new Set(),
  };
  setBounded(ledger.completedByJobKey, jobKey, recovered);
  return recovered;
}

export function buildReusedCompletedPollResult(
  jobId: string,
  rec: CompletedJobRecord,
  turnId?: string,
): AssistantPluginToolExecutionResult {
  const alreadyDelivered = Boolean(turnId && rec.deliveredTurns.has(turnId));
  const includeMedia = !alreadyDelivered;
  if (turnId) rec.deliveredTurns.add(turnId);

  return {
    out: JSON.stringify({
      ok: true,
      jobId,
      status: "succeeded",
      progress: 100,
      reused: true,
      ...(rec.apiFlavor ? { apiFlavor: rec.apiFlavor } : {}),
      assetId: rec.asset.assetId,
      url: rec.asset.url,
      mimeType: rec.asset.mimeType,
      bytes: rec.asset.bytes,
      label: rec.asset.label,
    }),
    step: `复用已完成视频资产（${rec.asset.assetId}）`,
    data: {
      jobId,
      status: "succeeded",
      progress: 100,
      reused: true,
      ...(rec.apiFlavor ? { apiFlavor: rec.apiFlavor } : {}),
      assetId: rec.asset.assetId,
      url: rec.asset.url,
      mimeType: rec.asset.mimeType,
      bytes: rec.asset.bytes,
    },
    ...(includeMedia ? { media: [rec.asset] } : {}),
  };
}

export function notifyObservedVideoJob(
  ctx: AssistantPluginContext,
  job: { toolName: string; jobId: string; status: string; aborted?: boolean },
): void {
  const meta = getVideoExecMeta(ctx);
  if (!meta?.onJobObserved) return;
  try {
    meta.onJobObserved({
      pluginId: ctx.pluginId,
      toolName: job.toolName,
      jobId: job.jobId,
      status: job.status,
      turnId: meta.turnId,
      aborted: job.aborted,
    });
  } catch {
    // ignore observer callback errors
  }
}

export function notifyVideoTurnRefusal(
  ctx: AssistantPluginContext,
  refusal: { code: string; message: string },
): void {
  const meta = getVideoExecMeta(ctx);
  if (!meta?.onTurnRefusal) return;
  try {
    meta.onTurnRefusal({
      pluginId: ctx.pluginId,
      code: refusal.code,
      message: refusal.message,
      turnId: meta.turnId,
    });
  } catch {
    // ignore observer callback errors
  }
}
