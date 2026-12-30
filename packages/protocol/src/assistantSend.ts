/**
 * Shared protocol contract for Personal Assistant send-chain safety:
 * - Single-source-of-truth message text length validation (ZERO silent truncation, ZERO split UTF-16 surrogates).
 * - Stable client send identity (`clientMessageId`) for exact WS/GET reconciliation, server-side idempotency,
 *   and targeted foreground turn cancellation (`POST /v1/assistant/stop`).
 */
import { ASSISTANT_QUEUE_LIMITS } from "./assistantQueue.ts";
import { isAssistantChatItem } from "./assistantConversation.ts";
import type { AssistantImageUploadInput, AssistantItem, AssistantItemAttachment, AssistantState } from "./index.ts";

/** Single source of truth for maximum owner message characters on upgraded Relays. */
export const ASSISTANT_MESSAGE_MAX_TEXT_CHARS = ASSISTANT_QUEUE_LIMITS.maxTextChars;

/** Conservative fallback limit for legacy/unconfirmed Relays (<= v0.3.46-beta.29) that slice at 4,000 chars. */
export const LEGACY_ASSISTANT_MAX_TEXT_CHARS = 4_000;

/** Bounded wait (ms) for a legacy Relay without `scopedStop` to confirm `POST /v1/assistant/stop` before releasing UI. */
export const LEGACY_ASSISTANT_STOP_CONFIRM_TIMEOUT_MS = 8_000;

export const LEGACY_ASSISTANT_STOP_CONFLICT_MESSAGE =
  "正在等待旧版中继确认停止上一轮，暂未发送新消息，请稍候再试";

export const LEGACY_ASSISTANT_STOP_UNCONFIRMED_ERROR =
  "停止请求未获旧版中继确认，模型可能仍在运行，请刷新状态或重试";

export const LEGACY_ASSISTANT_RETRY_VERIFY_ERROR =
  "当前中继不支持防重发，且未能刷新确认上一条是否已送达；为避免重复发送已暂缓重发，请稍后刷新后再试";

/** Send-chain capability advertisement returned by upgraded Relays in `GET /v1/assistant`. */
export interface AssistantSendCapabilities {
  maxTextChars: number;
  clientMessageId?: boolean;
  scopedStop?: boolean;
}

/** Capabilities advertised by this Relay build. */
export const RELAY_ASSISTANT_SEND_CAPABILITIES: AssistantSendCapabilities = {
  maxTextChars: ASSISTANT_MESSAGE_MAX_TEXT_CHARS,
  clientMessageId: true,
  scopedStop: true,
};

/**
 * Resolves the safe client-side character ceiling for the currently connected Relay:
 * - Mock/demo mode supports the full protocol limit locally.
 * - Upgraded Relays advertising `sendCapabilities.maxTextChars` unlock up to the shared protocol limit.
 * - Unknown or legacy Relays conservatively cap at `LEGACY_ASSISTANT_MAX_TEXT_CHARS` (4,000) BEFORE sending,
 *   preventing older Relays from silently truncating or splitting surrogate pairs with HTTP 200.
 */
export function resolveEffectiveAssistantMaxTextChars(
  capabilities: AssistantSendCapabilities | null | undefined,
  isMock = false,
): number {
  if (isMock) return ASSISTANT_MESSAGE_MAX_TEXT_CHARS;
  if (
    capabilities &&
    typeof capabilities.maxTextChars === "number" &&
    Number.isFinite(capabilities.maxTextChars) &&
    capabilities.maxTextChars > 0
  ) {
    return Math.min(Math.floor(capabilities.maxTextChars), ASSISTANT_MESSAGE_MAX_TEXT_CHARS);
  }
  return LEGACY_ASSISTANT_MAX_TEXT_CHARS;
}

/** Maximum length for a client-generated idempotency / correlation ID (`clientMessageId`). */
export const ASSISTANT_CLIENT_MESSAGE_ID_MAX_LEN = 128;

const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;

export interface AssistantTextValidationOk {
  ok: true;
  text: string;
  length: number;
  maxChars: number;
}

export interface AssistantTextValidationError {
  ok: false;
  code: "message_too_long" | "invalid_text";
  length: number;
  maxChars: number;
  message: string;
}

export type AssistantTextValidationResult = AssistantTextValidationOk | AssistantTextValidationError;

/**
 * Validates owner message text against the shared protocol limit without ever silently truncating
 * or slicing through UTF-16 surrogate pairs.
 */
export function validateAssistantUserText(
  raw: unknown,
  opts?: { maxChars?: number; trim?: boolean },
): AssistantTextValidationResult {
  const maxChars =
    typeof opts?.maxChars === "number" && Number.isFinite(opts.maxChars) && opts.maxChars > 0
      ? Math.floor(opts.maxChars)
      : ASSISTANT_MESSAGE_MAX_TEXT_CHARS;
  if (raw === undefined || raw === null) {
    return { ok: true, text: "", length: 0, maxChars };
  }
  if (typeof raw !== "string") {
    return { ok: false, code: "invalid_text", length: 0, maxChars, message: "消息内容必须是文字" };
  }
  const text = opts?.trim === false ? raw : raw.trim();
  if (text.length > maxChars) {
    return {
      ok: false,
      code: "message_too_long",
      length: text.length,
      maxChars,
      message: `消息内容过长（当前 ${text.length} 字，上限 ${maxChars} 字），未发送且已为你保留全文与附件，请精简或分段发送。`,
    };
  }
  return { ok: true, text, length: text.length, maxChars };
}

/**
 * Surrogate-pair-safe UTF-16 prefix helper for non-destructive display/cache previews ONLY.
 * Never use for truncating owner inputs; use `validateAssistantUserText` to reject over-limit sends.
 */
export function sliceUtf16WellFormed(text: string, maxChars: number): string {
  if (maxChars <= 0 || !text) return "";
  if (text.length <= maxChars) return text;
  let end = Math.floor(maxChars);
  if (end > 0) {
    const prev = text.charCodeAt(end - 1);
    const next = text.charCodeAt(end);
    // Do not split a UTF-16 high/low surrogate pair across the boundary.
    if (prev >= 0xd800 && prev <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
      end -= 1;
    }
  }
  return text.slice(0, end);
}

/** Normalizes and validates an optional `clientMessageId`. Returns `null` when explicitly malformed. */
export function parseClientMessageId(raw: unknown): { ok: true; value: string | undefined } | { ok: false; message: string } {
  if (raw === undefined || raw === null) return { ok: true, value: undefined };
  if (typeof raw !== "string") return { ok: false, message: "消息发送标识必须是文字" };
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: undefined };
  if (trimmed.length > ASSISTANT_CLIENT_MESSAGE_ID_MAX_LEN || CONTROL_CHARS_RE.test(trimmed)) {
    return { ok: false, message: "消息发送标识格式无效" };
  }
  return { ok: true, value: trimmed };
}

let clientMsgIdSeq = 0;

/** Generates a collision-resistant client send identity (`clientMessageId`) for one logical message draft. */
export function createAssistantClientMessageId(prefix = "cmsg"): string {
  clientMsgIdSeq += 1;
  const gCrypto = typeof globalThis !== "undefined" ? (globalThis as { crypto?: { randomUUID?: () => string } }).crypto : undefined;
  const entropy =
    typeof gCrypto?.randomUUID === "function"
      ? gCrypto.randomUUID().replace(/-/g, "").slice(0, 12)
      : `${Math.random().toString(36).slice(2, 10)}${Math.random().toString(36).slice(2, 6)}`;
  return `${prefix}_${Date.now().toString(36)}_${clientMsgIdSeq.toString(36)}_${entropy}`;
}

/** Optional target specification sent with `POST /v1/assistant/stop` so late stops never abort newer turns. */
export interface AssistantStopTarget {
  clientMessageId?: string;
  itemId?: string;
}

export interface AssistantStopResponse {
  ok?: boolean;
  stopped: boolean;
  hadActiveTurn?: boolean;
  pendingCancel?: boolean;
  stale?: boolean;
  matched?: boolean;
  /** True when an older/unknown Relay returned `stopped: false` while a send was still in flight without pending-cancel support. */
  notStoppedYet?: boolean;
  scopedStopSupported?: boolean;
}

/** Parses optional target fields from a `POST /v1/assistant/stop` JSON body. */
export function parseAssistantStopTarget(raw: unknown): AssistantStopTarget | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  const rawCid = rec.targetClientMessageId ?? rec.clientMessageId;
  const rawItem = rec.targetItemId ?? rec.itemId;
  const cid = parseClientMessageId(rawCid);
  const item = parseClientMessageId(rawItem);
  const clientMessageId = cid.ok ? cid.value : undefined;
  const itemId = item.ok ? item.value : undefined;
  if (!clientMessageId && !itemId) return undefined;
  return {
    ...(clientMessageId ? { clientMessageId } : {}),
    ...(itemId ? { itemId } : {}),
  };
}

export const OPTIMISTIC_ASSISTANT_ITEM_PREFIX = "__opt_u_";
export const FAILED_ASSISTANT_ITEM_PREFIX = "__failed_u_";

export function isLocalAssistantPseudoItemId(id: string): boolean {
  return id.startsWith(OPTIMISTIC_ASSISTANT_ITEM_PREFIX) || id.startsWith(FAILED_ASSISTANT_ITEM_PREFIX);
}

/** Exact per-attachment equality check (name, mime, and full base64 payload) so swapped images never collide. */
export function areAssistantImagesIdentical(
  a: readonly { name?: string; mime?: string; data?: string }[] | undefined,
  b: readonly { name?: string; mime?: string; data?: string }[] | undefined,
): boolean {
  const la = a ?? [];
  const lb = b ?? [];
  if (la.length !== lb.length) return false;
  for (let i = 0; i < la.length; i += 1) {
    const xa = la[i]!, xb = lb[i]!;
    if ((xa.name ?? "") !== (xb.name ?? "") || (xa.mime ?? "") !== (xb.mime ?? "") || (xa.data ?? "") !== (xb.data ?? "")) {
      return false;
    }
  }
  return true;
}

/** Full-content deterministic signature of staged upload images (scans every character, zero prefix/suffix blind spot). */
export function buildAssistantImageSignature(
  images: readonly { name?: string; mime?: string; data?: string }[] | undefined,
): string {
  if (!images || images.length === 0) return "";
  return images
    .map((img) => {
      const data = img.data ?? "";
      let h1 = 0x811c9dc5;
      let h2 = 0x9e3779b1;
      for (let i = 0; i < data.length; i += 1) {
        const ch = data.charCodeAt(i);
        h1 = Math.imul(h1 ^ ch, 0x01000193) >>> 0;
        h2 = Math.imul(h2 ^ (ch + i), 0x85ebca6b) >>> 0;
      }
      return `${img.name ?? ""}|${img.mime ?? ""}|${data.length}|${h1.toString(16)}|${h2.toString(16)}`;
    })
    .join("\u001f");
}

/**
 * Resolves the active turn target for `POST /v1/assistant/stop` so a late stop packet
 * only cancels the intended send/turn and never aborts a newer message sent right after Stop.
 */
export function resolveAssistantStopTarget<T extends PendingAssistantSendCandidate & { stopped?: boolean }>(
  pending: Iterable<T>,
  items: readonly AssistantItem[],
  scope: { server: string | null; epoch: number },
): AssistantStopTarget | undefined {
  let latestPending: T | undefined;
  for (const entry of pending) {
    if (!entry.reconciled && !entry.stopped && entry.server === scope.server && entry.epoch === scope.epoch) {
      latestPending = entry;
    }
  }
  if (latestPending?.clientMessageId) {
    return { clientMessageId: latestPending.clientMessageId };
  }
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const item = items[i]!;
    if (item.role === "user" && !isLocalAssistantPseudoItemId(item.id)) {
      return {
        itemId: item.id,
        ...(item.clientMessageId ? { clientMessageId: item.clientMessageId } : {}),
      };
    }
  }
  return undefined;
}

export interface PendingAssistantSendCandidate {
  optId: string;
  server: string;
  epoch: number;
  deviceId?: string | null;
  clientMessageId?: string;
  text: string;
  attachmentCount: number;
  attachmentNames?: readonly string[];
  baselineUserIds: ReadonlySet<string>;
  reconciled: boolean;
}

/**
 * Authoritatively reconciles an arriving canonical user `AssistantItem` (from WS or GET)
 * against in-flight optimistic sends on the current client.
 *
 * - Whenever `canonical.clientMessageId` is present (modern Relay), matches STRICTLY by
 *   `clientMessageId` and NEVER guesses by `(text, attachmentCount)`.
 * - When `canonical.clientMessageId` is absent (legacy Relay or older unit test fixture),
 *   rejects mismatched sender `viewerDeviceId` or attachment names/counts before falling back
 *   to text+attachment count matching.
 */
export function matchPendingAssistantSend<T extends PendingAssistantSendCandidate>(
  canonical: AssistantItem,
  pending: Iterable<T>,
  scope: { server: string | null; epoch: number; deviceId?: string | null },
  isLocalPseudoId: (id: string) => boolean,
): T | null {
  if (canonical.role !== "user" || !isAssistantChatItem(canonical) || isLocalPseudoId(canonical.id)) return null;
  const canonicalCid = typeof canonical.clientMessageId === "string" && canonical.clientMessageId.trim()
    ? canonical.clientMessageId.trim()
    : undefined;

  if (canonicalCid) {
    for (const entry of pending) {
      if (
        !entry.reconciled &&
        entry.server === scope.server &&
        entry.epoch === scope.epoch &&
        entry.clientMessageId === canonicalCid
      ) {
        return entry;
      }
    }
    return null;
  }

  const targetText = canonical.text.trim();
  const targetAtts = canonical.attachments ?? [];
  const targetAttCount = targetAtts.length;
  const canonicalDeviceId = canonical.sourceDevice?.viewerDeviceId?.trim() || undefined;

  for (const entry of pending) {
    if (
      entry.reconciled ||
      entry.server !== scope.server ||
      entry.epoch !== scope.epoch ||
      entry.baselineUserIds.has(canonical.id)
    ) {
      continue;
    }
    const entryDeviceId = (entry.deviceId ?? scope.deviceId)?.trim() || undefined;
    if (canonicalDeviceId && entryDeviceId && canonicalDeviceId !== entryDeviceId) {
      continue;
    }
    if (entry.text.trim() !== targetText || entry.attachmentCount !== targetAttCount) {
      continue;
    }
    if (targetAttCount > 0 && entry.attachmentNames && entry.attachmentNames.length === targetAttCount) {
      const sameNames = targetAtts.every((att, idx) => !att.name || !entry.attachmentNames![idx] || att.name === entry.attachmentNames![idx]);
      if (!sameNames) continue;
    }
    return entry;
  }
  return null;
}

/**
 * Bounded legacy stop execution for Relays that do not advertise `sendCapabilities.scopedStop`:
 * waits for `POST /v1/assistant/stop` to settle (or aborts after `timeoutMs`), guaranteeing that
 * follow-up sends cannot race ahead of an unscoped legacy stop while preventing infinite UI lockup
 * if the connection drops without replying.
 */
export async function runBoundedLegacyAssistantStop(
  sendStop: (signal: AbortSignal) => Promise<AssistantStopResponse>,
  opts: { hadPendingSend: boolean; controller: AbortController; timeoutMs?: number },
): Promise<AssistantStopResponse> {
  const timeoutMs =
    typeof opts.timeoutMs === "number" && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
      ? Math.floor(opts.timeoutMs)
      : LEGACY_ASSISTANT_STOP_CONFIRM_TIMEOUT_MS;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let timedOut = false;
  const timeoutPromise = new Promise<null>((resolve) => {
    timer = setTimeout(() => {
      timedOut = true;
      opts.controller.abort();
      resolve(null);
    }, timeoutMs);
  });
  const requestPromise = Promise.resolve()
    .then(() => sendStop(opts.controller.signal))
    .then(
      (res) => ({ ok: true as const, res }),
      () => ({ ok: false as const, res: null }),
    );
  try {
    const winner = await Promise.race([requestPromise, timeoutPromise]);
    if (timedOut || winner === null || !winner.ok || !winner.res) {
      return { ok: false, stopped: false, notStoppedYet: true, scopedStopSupported: false };
    }
    const r = winner.res;
    const stopped = Boolean(r.stopped);
    const notStoppedYet = !stopped && !r.pendingCancel && !r.stale && (opts.hadPendingSend || true);
    return {
      ok: r.ok !== false,
      stopped,
      ...(r.pendingCancel ? { pendingCancel: true } : {}),
      ...(r.stale ? { stale: true } : {}),
      ...(notStoppedYet ? { notStoppedYet: true, scopedStopSupported: false } : {}),
    };
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

/**
 * Read-back verification for retries against legacy Relays without server-side `clientMessageId`
 * idempotency: fetches canonical state first and checks whether the lost-ACK message already landed.
 */
export async function verifyLegacyAssistantRetryDelivered(
  fetchState: () => Promise<AssistantState>,
  candidate: Omit<PendingAssistantSendCandidate, "optId" | "reconciled">,
): Promise<{ ok: true; delivered: boolean; state: AssistantState } | { ok: false }> {
  let state: AssistantState;
  try {
    state = await fetchState();
  } catch {
    return { ok: false };
  }
  const probe: PendingAssistantSendCandidate = {
    ...candidate,
    optId: "__legacy_retry_probe__",
    reconciled: false,
  };
  const scope = { server: candidate.server, epoch: candidate.epoch, deviceId: candidate.deviceId };
  const delivered = state.items.some(
    (item) => matchPendingAssistantSend(item, [probe], scope, isLocalAssistantPseudoItemId) !== null,
  );
  return { ok: true, delivered, state };
}

/** Normalizes `AssistantState.sendCapabilities` into explicit conservative booleans for clients. */
export function normalizeAssistantSendCapabilities(
  raw: AssistantSendCapabilities | null | undefined,
): Required<AssistantSendCapabilities> {
  if (!raw) return { maxTextChars: LEGACY_ASSISTANT_MAX_TEXT_CHARS, clientMessageId: false, scopedStop: false };
  return {
    maxTextChars: resolveEffectiveAssistantMaxTextChars(raw),
    clientMessageId: Boolean(raw.clientMessageId),
    scopedStop: Boolean(raw.scopedStop),
  };
}

/** Builds optimistic preview attachment stubs when a caller passes upload images without prebuilt previews. */
export function buildAssistantOptimisticPreviewAttachments(
  images: readonly AssistantImageUploadInput[] | undefined,
  previewAttachments: readonly AssistantItemAttachment[] | undefined,
): AssistantItemAttachment[] | undefined {
  if (previewAttachments?.length) return previewAttachments.map((a) => ({ ...a }));
  if (!images?.length) return undefined;
  const now = Date.now().toString(36);
  return images.map((img, idx) => ({
    id: `opt-att-${now}-${idx}`,
    kind: "image" as const,
    name: img.name,
    mime: img.mime,
    size: Math.max(1, Math.floor((img.data.length * 3) / 4)),
    ...(img.width !== undefined ? { width: img.width } : {}),
    ...(img.height !== undefined ? { height: img.height } : {}),
    previewUrl: `data:${img.mime};base64,${img.data}`,
  }));
}

/** Builds the JSON body for `POST /v1/assistant/stop` from an optional resolved stop target. */
export function buildAssistantStopRequestBody(target: AssistantStopTarget | undefined): Record<string, string> {
  if (!target) return {};
  return {
    ...(target.clientMessageId ? { targetClientMessageId: target.clientMessageId } : {}),
    ...(target.itemId ? { targetItemId: target.itemId } : {}),
  };
}

/** Normalizes a modern Relay `POST /v1/assistant/stop` response with explicit `notStoppedYet` detection. */
export function formatScopedAssistantStopResponse(
  r: AssistantStopResponse | null | undefined,
  hadPendingSend: boolean,
): AssistantStopResponse {
  const stopped = Boolean(r?.stopped);
  const notStoppedYet = !stopped && !r?.pendingCancel && !r?.stale && hadPendingSend;
  return {
    ok: r?.ok !== false,
    stopped,
    ...(r?.pendingCancel ? { pendingCancel: true } : {}),
    ...(r?.stale ? { stale: true } : {}),
    ...(notStoppedYet ? { notStoppedYet: true, scopedStopSupported: true } : {}),
  };
}
