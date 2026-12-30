/**
 * Structured reply & silent-disposition semantics shared across Relay IM bridges
 * (QQ, WeChat, DingTalk, WeCom).
 *
 * Security & silence invariants:
 * - Blank/empty string, `null`, `undefined`, explicit `{ kind: "silent", reason }`, or
 *   `{ kind: "error_silent" }` MUST resolve deterministically to silent disposition.
 * - Bridges MUST NEVER fabricate placeholder chatter when upstream returns empty/silent,
 *   and MUST fail closed silently on exceptions rather than leaking errors to external chats.
 */

export type BridgeSilentReason =
  | "ignored"
  | "absorbed"
  | "taken_over"
  | "coalesced_follower"
  | "muted"
  | "empty";

export type BridgeStructuredReply =
  | { readonly kind: "reply"; readonly text: string }
  | { readonly kind: "silent"; readonly reason: BridgeSilentReason }
  | { readonly kind: "error_silent"; readonly error?: string };

/** Raw return value accepted from `deps.askAssistant` (backward compatible with `Promise<string>`). */
export type BridgeRawReply = string | null | undefined | BridgeStructuredReply;

export type ResolvedBridgeReply =
  | { readonly kind: "reply"; readonly text: string }
  | { readonly kind: "silent"; readonly reason: BridgeSilentReason }
  | { readonly kind: "error_silent"; readonly error?: string };

const VALID_SILENT_REASONS = new Set<BridgeSilentReason>([
  "ignored",
  "absorbed",
  "taken_over",
  "coalesced_follower",
  "muted",
  "empty",
]);

function normalizeSilentReason(raw: unknown): BridgeSilentReason {
  if (typeof raw === "string" && VALID_SILENT_REASONS.has(raw as BridgeSilentReason)) {
    return raw as BridgeSilentReason;
  }
  return "empty";
}

/**
 * Resolves any legacy string/null/undefined or structured `askAssistant` return value into a
 * strict discriminated disposition (`reply` vs `silent` vs `error_silent`).
 */
export function resolveBridgeReplyDisposition(raw: BridgeRawReply): ResolvedBridgeReply {
  if (raw === null || raw === undefined) {
    return { kind: "silent", reason: "empty" };
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    return trimmed ? { kind: "reply", text: trimmed } : { kind: "silent", reason: "empty" };
  }
  if (typeof raw === "object") {
    if (raw.kind === "silent") {
      return { kind: "silent", reason: normalizeSilentReason(raw.reason) };
    }
    if (raw.kind === "error_silent") {
      const cleanErr = typeof raw.error === "string" && raw.error.trim() ? raw.error.trim() : undefined;
      return cleanErr ? { kind: "error_silent", error: cleanErr } : { kind: "error_silent" };
    }
    if (raw.kind === "reply") {
      const trimmed = typeof raw.text === "string" ? raw.text.trim() : "";
      return trimmed ? { kind: "reply", text: trimmed } : { kind: "silent", reason: "empty" };
    }
  }
  return { kind: "silent", reason: "empty" };
}

/** Classifies a thrown exception inside a bridge turn into a fail-closed silent event record. */
export function classifyBridgeTurnError(err: unknown): {
  readonly silentControlFlow: boolean;
  readonly reason: string;
  readonly message: string;
} {
  if (err && typeof err === "object") {
    const rec = err as { name?: unknown; code?: unknown; reason?: unknown; message?: unknown };
    const name = typeof rec.name === "string" ? rec.name : "";
    const code = typeof rec.code === "string" ? rec.code.toLowerCase() : "";
    const reason = typeof rec.reason === "string" ? rec.reason.toLowerCase() : "";
    const message = typeof rec.message === "string" && rec.message.trim() ? rec.message.trim() : String(err);
    if (
      name === "AbortError" ||
      code === "aborted" ||
      code === "cancelled" ||
      code === "taken_over" ||
      code === "silent" ||
      VALID_SILENT_REASONS.has(reason as BridgeSilentReason)
    ) {
      return {
        silentControlFlow: true,
        reason: VALID_SILENT_REASONS.has(reason as BridgeSilentReason) ? reason : code || "aborted",
        message,
      };
    }
    return { silentControlFlow: false, reason: code || "turn_error", message };
  }
  return { silentControlFlow: false, reason: "turn_error", message: String(err) };
}

export type BridgeEventSink = (
  level: "info" | "warn" | "error",
  msg: string,
  data?: Record<string, unknown>,
) => void;

/** Records a structured silent-turn event without emitting any external IM message. */
export function emitBridgeTurnSilent(
  onEvent: BridgeEventSink | undefined,
  channel: "qq" | "wechat" | "dingtalk" | "wecom",
  disposition: Exclude<ResolvedBridgeReply, { readonly kind: "reply" }>,
  meta: Record<string, unknown>,
): void {
  onEvent?.("info", `${channel} turn silent`, {
    ...meta,
    reason: disposition.kind === "silent" ? disposition.reason : "error_silent",
  });
}

/** Records a fail-closed turn exception without leaking errors or default chatter to external chats. */
export function emitBridgeTurnError(
  onEvent: BridgeEventSink | undefined,
  channel: "qq" | "wechat" | "dingtalk" | "wecom",
  err: unknown,
  meta: Record<string, unknown>,
): void {
  const info = classifyBridgeTurnError(err);
  onEvent?.(
    info.silentControlFlow ? "info" : "error",
    info.silentControlFlow ? `${channel} turn silent` : `${channel} turn failed`,
    { ...meta, reason: info.reason, error: info.message },
  );
}

/**
 * Dispatches an inbound bridge turn immediately (WITHOUT serializing `askAssistant`
 * behind earlier in-flight turns on the same chat, so downstream `ChannelIngressCoalescer`
 * can merge rapid bursts & mid-turn corrections) while keeping `chatQueues.get(queueKey)`
 * as a single barrier Promise that resolves only after EVERY in-flight turn on `queueKey`
 * has settled.
 */
export function trackBridgeChatTurn(
  chatQueues: Map<string, Promise<void>>,
  queueKey: string,
  run: () => Promise<void>,
): Promise<void> {
  const prev = chatQueues.get(queueKey);
  const current = Promise.resolve()
    .then(run)
    .catch(() => {});
  const combined: Promise<void> = prev
    ? Promise.all([prev.catch(() => {}), current]).then(() => {})
    : current;
  const tracked = combined.finally(() => {
    if (chatQueues.get(queueKey) === tracked) {
      chatQueues.delete(queueKey);
    }
  });
  chatQueues.set(queueKey, tracked);
  return tracked;
}

/**
 * Serializes ONLY outbound reply delivery per chat key (preserving multi-chunk ordering and
 * platform passive-reply sequence counters) without blocking concurrent inbound turns from
 * reaching `askAssistant` / `ChannelIngressCoalescer`.
 */
export function enqueueBridgeOutbound<T>(
  outboundQueues: Map<string, Promise<void>>,
  queueKey: string,
  deliver: () => Promise<T>,
): Promise<T> {
  const prev = outboundQueues.get(queueKey) ?? Promise.resolve();
  const run = prev.catch(() => {}).then(deliver);
  const settled = run
    .then(
      () => {},
      () => {},
    )
    .finally(() => {
      if (outboundQueues.get(queueKey) === settled) {
        outboundQueues.delete(queueKey);
      }
    });
  outboundQueues.set(queueKey, settled);
  return run;
}


export type BridgeReceipt = {
  ok: boolean;
  externalMessageId?: string;
  suppressed?: boolean;
  unverified?: boolean;
  error?: string;
  sentChunks?: number;
  totalChunks?: number;
};
export type BridgeDelivery = (text: string, active?: () => boolean) => Promise<BridgeReceipt>;

/**
 * Only the bridge knows the passive token, sequence or live socket. Lend that single-use
 * capability to the phone service, so the persisted result follows the transport. Legacy
 * callers that return only a string still use exactly the same transport, once.
 */
export async function serveBridgeTurn(
  channel: "wechat" | "qq" | "wecom" | "dingtalk" | "feishu",
  onEvent: BridgeEventSink | undefined,
  meta: Record<string, unknown>,
  ask: (deliver: BridgeDelivery) => Promise<BridgeRawReply>,
  send: BridgeDelivery,
): Promise<void> {
  let attempt: Promise<BridgeReceipt> | undefined;
  let settled = false;
  const deliver: BridgeDelivery = (text, active) => attempt ??= send(text, active).then(result => {
    const partial = (result.sentChunks ?? 0) > 0 && !result.ok;
    // A local WebSocket write is not a remote acceptance. Never label it as delivered.
    if (partial || (channel === "wecom" && result.ok)) return { ...result, ok:false, unverified:true };
    return result;
  }).catch(() => ({ok:false, unverified:true, error:"delivery_unverified"})).finally(() => { settled = true; });
  const disposition = resolveBridgeReplyDisposition(await ask(deliver));
  const viaPhone = Boolean(attempt);
  if (!attempt && disposition.kind === "reply") await deliver(disposition.text);
  if (!attempt) {
    if (channel !== "feishu" && disposition.kind !== "reply") emitBridgeTurnSilent(onEvent, channel, disposition, meta);
    return;
  }
  // The phone consumer already waited for the bounded provider receipt. A late write is
  // neither a new attempt nor positive evidence of delivery for this turn.
  if (viaPhone && !settled) {
    onEvent?.("warn", channel + " turn unverified", meta);
    return;
  }
  const result = await attempt;
  if (result.suppressed) return;
  if (result.ok || (!viaPhone && channel === "wecom" && result.unverified)) {
    onEvent?.("info", channel + " turn replied", meta);
  } else {
    onEvent?.("warn", channel + (result.unverified ? " turn unverified" : " turn failed"), meta);
  }
}

/** A timed-out or interrupted send may already have reached the provider. Do not retry it. */
export async function awaitBridgeReceipt(
  channel: string,
  timeoutMs: number,
  dispatch: (active: () => boolean) => Promise<BridgeReceipt>,
): Promise<BridgeReceipt> {
  let active = true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const receipt = await Promise.race([
      dispatch(() => active),
      new Promise<BridgeReceipt>(resolve => {
        timer = setTimeout(() => resolve({ok:false, unverified:true, error:"delivery_timeout_unverified"}), timeoutMs);
        timer.unref?.();
      }),
    ]);
    if (receipt.suppressed) return {ok:false, suppressed:true};
    const id = receipt.externalMessageId?.trim();
    if (receipt.unverified || receipt.error === "delivery_unverified" || (receipt.ok && channel === "wecom")
      || (!receipt.ok && (receipt.sentChunks ?? 0) > 0)
      || (receipt.ok && receipt.totalChunks !== undefined && receipt.sentChunks !== receipt.totalChunks)) {
      return {ok:false, unverified:true, error:receipt.error || "delivery_unverified"};
    }
    if (channel === "feishu" && ((receipt.ok && !id) || receipt.error === "feishu_missing_receipt_message_id")) {
      return {ok:false, unverified:true, error:"feishu_missing_receipt_message_id"};
    }
    return receipt.ok ? {ok:true, ...(id ? {externalMessageId:id} : {})}
      : {ok:false, error:receipt.error || channel + "_send_rejected"};
  } catch {
    return {ok:false, unverified:true, error:"delivery_unverified"};
  } finally {
    active = false;
    clearTimeout(timer);
  }
}

/** A 200 response can still carry DingTalk's application error, or no acknowledgement at all. */
export async function dingReceipt(res: Response, proactive = false): Promise<string | undefined> {
  if (!res.ok) return "dingtalk_http_" + res.status;
  const body = await res.json().catch(() => null) as {errcode?:number;code?:string;processQueryKey?:string;invalidStaffIdList?:unknown[]} | null;
  if (!body) return "delivery_unverified";
  if ((body.errcode !== undefined && body.errcode !== 0) || body.code || body.invalidStaffIdList?.length) return "dingtalk_rejected";
  if (proactive ? !body.processQueryKey?.trim() : body.errcode !== 0) return "delivery_unverified";
}
