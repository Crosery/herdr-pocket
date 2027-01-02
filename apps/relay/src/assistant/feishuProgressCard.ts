/**
 * Single-card in-place progress & guarded delivery controller for Feishu replies.
 *
 * Guarantees:
 * - Short questions reply directly in-place with zero extra status-card noise.
 * - Slow tasks post AT MOST ONE progress card anchored to the trigger message/topic
 *   and patch that same card monotonically (`thinking` -> `working` -> `terminal`),
 *   rejecting stale/out-of-order stage transitions idempotently.
 * - Enforces live pre-send fencing (takeover, recall, mute, binding revocation) before
 *   creating the card, before every patch, and before every overflow chunk so human
 *   takeover never suffers late assistant follow-ups.
 * - Verifies returned `messageId` and `threadId` on every chunk; distinguishes explicit
 *   provider rejection (`failed`) from interrupted/partial/mismatched delivery (`unverified`).
 */
import { createHash } from "node:crypto";
import { splitFeishuReplyChunks, type FeishuApiClient, type FeishuReplyMessageResult } from "./feishuBridge.ts";

export const FEISHU_SLOW_PROGRESS_DEFAULT_DELAY_MS = 1_800;
/** Bounded threshold in natural `"text"` mode before posting one concise progress notice so slow turns are not silent. */
export const FEISHU_SLOW_TEXT_PROGRESS_DELAY_MS = 8_000;
const PUBLIC_SAFE_SLOW_TEXT_NOTICE = "收到，正在帮你处理，稍等片刻…";

/**
 * Default Feishu reply delivery mode:
 * - `"text"`: natural Feishu plain-text chat messages (`msg_type: "text"`) with zero
 *   placeholder status cards (uses lightweight native `OnIt` reaction while generating).
 * - `"card"`: explicit opt-in legacy single-card in-place progress mode.
 */
export type FeishuReplyDeliveryMode = "text" | "card";
export const FEISHU_DEFAULT_REPLY_MODE: FeishuReplyDeliveryMode = "text";

export type FeishuProgressStage = "thinking" | "working" | "answer" | "settled" | "cancelled" | "pending_approval" | "failed" | "unverified";

const STAGE_RANK: Readonly<Record<FeishuProgressStage, number>> = {
  thinking: 1,
  working: 2,
  answer: 3,
  settled: 3,
  cancelled: 3,
  pending_approval: 3,
  failed: 3,
  unverified: 3,
};

const PUBLIC_SAFE_FAILURE_BODY = "暂时无法完成答复，请稍后再试。";
const PUBLIC_SAFE_TIMEOUT_TEXT_REPLY = "刚才思考超时了，没能顺利回上，你可以再发我一次试试。";
const PUBLIC_SAFE_GENERIC_TEXT_REPLY = "刚才处理出了点小状况，稍后再发我一次试试。";
const PUBLIC_SAFE_SETTLED_BODY = "当前没有需要补充的内容。";
const PUBLIC_SAFE_APPROVAL_BODY = "这件事还需要确认。";
const PUBLIC_SAFE_APPROVAL_SENT_BODY = "请查看最新消息。";
const PUBLIC_SAFE_APPROVAL_CANCELLED_BODY = "这条消息不会公开答复。";
const PUBLIC_SAFE_APPROVAL_UNVERIFIED_BODY = "这条回复可能已经发出，先别重复提交。";

/** Maps any internal generation/bridge error to concise, public-safe natural Chinese text (zero diagnostic leaks). */
export function formatPublicSafeFeishuFailureText(rawError?: string): string {
  const msg = typeof rawError === "string" ? rawError : "";
  if (/timeout|timed?\s*out|超时|etimedout/i.test(msg)) {
    return PUBLIC_SAFE_TIMEOUT_TEXT_REPLY;
  }
  return PUBLIC_SAFE_GENERIC_TEXT_REPLY;
}

export interface FeishuGuardedDeliveryReceipt {
  ok: boolean;
  externalMessageId?: string;
  externalThreadId?: string;
  suppressed?: boolean;
  unverified?: boolean;
  error?: string;
  sentChunks: number;
  totalChunks: number;
  usedProgressCard?: boolean;
}

/** Deterministic idempotency UUID (`<= 32` hex chars) for direct/progress Feishu replies. */
export function buildFeishuReplyUuid(scope: string, bindingId: string, messageId: string, suffix = "0"): string {
  return createHash("sha256").update(`feishu:${scope}:${bindingId}:${messageId}:${suffix}`).digest("hex").slice(0, 32);
}

/** Classifies a Feishu API error: explicit provider HTTP/API rejection (excluding retryable 429) is `failed`; transport/rate-limit is `unverified`. */
export function classifyFeishuApiFailure(err: unknown): { rejected: boolean; message: string } {
  const rec = err && typeof err === "object" ? (err as { isRejection?: unknown; isRateLimited?: unknown; httpStatus?: unknown; feishuCode?: unknown; message?: unknown }) : null;
  const message = rec && typeof rec.message === "string" && rec.message.trim()
    ? rec.message.trim()
    : err instanceof Error && err.message.trim()
      ? err.message.trim()
      : String(err || "feishu_send_failed");
  const isRateLimited = rec?.isRateLimited === true || rec?.httpStatus === 429 || rec?.feishuCode === 99991400;
  const rejected =
    !isRateLimited &&
    (rec?.isRejection === true ||
      (typeof rec?.httpStatus === "number" && rec.httpStatus >= 400 && rec.httpStatus < 500) ||
      (typeof rec?.feishuCode === "number" && rec.feishuCode !== 0));
  return { rejected, message };
}

/** Builds a clean, no-emoji Feishu interactive card payload for in-place progress and final delivery. */
export function buildFeishuProgressCardPayload(input: {
  stage: FeishuProgressStage;
  body: string;
  assistantName?: string;
}): Record<string, unknown> {
  const name = input.assistantName?.trim() || "助理";
  const headerByStage: Record<FeishuProgressStage, { title: string; template: string }> = {
    thinking: { title: `${name} · 正在处理`, template: "blue" },
    working: { title: `${name} · 正在处理`, template: "blue" },
    answer: { title: `${name} · 已回复`, template: "green" },
    settled: { title: `${name} · 无需回复`, template: "grey" },
    cancelled: { title: `${name} · 暂不回复`, template: "grey" },
    pending_approval: { title: `${name} · 暂缓回复`, template: "orange" },
    failed: { title: `${name} · 暂未能回复`, template: "red" },
    unverified: { title: `${name} · 发送结果未明`, template: "orange" },
  };
  const meta = headerByStage[input.stage];
  return {
    config: { wide_screen_mode: true, update_multi: true },
    header: {
      template: meta.template,
      title: { tag: "plain_text", content: meta.title },
    },
    elements: [
      {
        tag: "markdown",
        content: input.body.trim() || "请稍候片刻…",
      },
    ],
  };
}

export class FeishuProgressCardController {
  private readonly api: FeishuApiClient;
  private readonly bindingId: string;
  private readonly messageId: string;
  private readonly expectedThreadId?: string;
  private readonly pinThread: boolean;
  private readonly assistantName?: string;
  private readonly isAllowed: () => boolean;
  private readonly replyMode: FeishuReplyDeliveryMode;
  private readonly progressDelayMs: number;
  private readonly slowTextNoticeDelayMs: number;
  private readonly onStageApplied?: (stage: FeishuProgressStage, cardMessageId: string) => void;

  private timer: ReturnType<typeof setTimeout> | null = null;
  private serial: Promise<void> = Promise.resolve();
  private currentRank = 0;
  private currentStage: FeishuProgressStage | null = null;
  private closed = false;
  private cardMessageId = "";
  private cardThreadId?: string;
  private cardCreationFailed = false;
  private slowTextNoticeSent = false;

  constructor(opts: {
    api: FeishuApiClient;
    bindingId: string;
    messageId: string;
    expectedThreadId?: string;
    pinThread: boolean;
    assistantName?: string;
    isAllowed: () => boolean;
    replyMode?: FeishuReplyDeliveryMode;
    progressDelayMs?: number;
    slowTextNoticeDelayMs?: number;
    onStageApplied?: (stage: FeishuProgressStage, cardMessageId: string) => void;
  }) {
    this.api = opts.api;
    this.bindingId = opts.bindingId;
    this.messageId = opts.messageId;
    this.expectedThreadId = opts.expectedThreadId;
    this.pinThread = opts.pinThread;
    this.assistantName = opts.assistantName;
    this.isAllowed = opts.isAllowed;
    // Default strictly to natural plain-text chat mode (`"text"`). Legacy progress cards activate
    // ONLY when explicitly requested via `replyMode: "card"` or a non-negative `progressDelayMs`.
    this.replyMode = opts.replyMode ?? (opts.progressDelayMs !== undefined && opts.progressDelayMs >= 0 ? "card" : FEISHU_DEFAULT_REPLY_MODE);
    this.progressDelayMs = opts.progressDelayMs ?? (this.replyMode === "card" ? FEISHU_SLOW_PROGRESS_DEFAULT_DELAY_MS : -1);
    this.slowTextNoticeDelayMs = opts.slowTextNoticeDelayMs ?? (this.replyMode === "text" ? FEISHU_SLOW_TEXT_PROGRESS_DELAY_MS : -1);
    this.onStageApplied = opts.onStageApplied;
  }

  private supportsInteractiveCards(): boolean {
    return (
      typeof this.api.replyInteractiveCard === "function" &&
      typeof this.api.patchInteractiveCard === "function" &&
      this.api.supportsInteractiveCardPatch?.() !== false
    );
  }

  /**
   * Arms slow-turn progress feedback:
   * - In `"card"` mode: posts a single in-place progress card after `progressDelayMs`.
   * - In default `"text"` mode: NEVER posts interactive cards; posts at most one concise fenced
   *   plain-text notice only if the turn exceeds `slowTextNoticeDelayMs` (default 8s).
   */
  armSlowProgress(initialBody = "请稍候片刻…"): void {
    if (this.closed || this.timer) return;
    if (this.replyMode === "card") {
      if (this.progressDelayMs < 0 || !this.supportsInteractiveCards()) return;
      this.timer = setTimeout(() => {
        this.timer = null;
        void this.updateStage("thinking", initialBody);
      }, this.progressDelayMs);
      this.timer.unref?.();
      return;
    }
    if (this.slowTextNoticeDelayMs < 0 || this.slowTextNoticeSent || typeof this.api.replyTextMessage !== "function") return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.serial = this.serial.then(async () => {
        if (this.closed || this.currentRank >= 3 || this.slowTextNoticeSent || !this.isAllowed()) return;
        this.slowTextNoticeSent = true;
        try {
          await this.api.replyTextMessage(this.messageId, PUBLIC_SAFE_SLOW_TEXT_NOTICE, {
            ...(this.pinThread ? { replyInThread: true } : {}),
            uuid: buildFeishuReplyUuid("slow_notice", this.bindingId, this.messageId, "0"),
          });
        } catch {
          // Best-effort progress notice only; final answer delivery remains unaffected.
        }
      });
    }, this.slowTextNoticeDelayMs);
    this.timer.unref?.();
  }

  get sentSlowTextNotice(): boolean {
    return this.slowTextNoticeSent;
  }

  /** Cancels any pending slow-progress timer without touching an already posted card. */
  disarmTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  /** Monotonically posts or updates the single progress card in-place. Rejects stale/older stages idempotently. */
  updateStage(stage: "thinking" | "working", body: string): Promise<boolean> {
    const rank = STAGE_RANK[stage];
    const run = this.serial.then(async (): Promise<boolean> => {
      if (this.closed || this.currentRank >= 3 || rank < this.currentRank || !this.supportsInteractiveCards()) {
        return false;
      }
      if (rank === this.currentRank && this.currentStage === stage && this.cardMessageId) {
        // Allow same-rank working detail refresh only for "working"; skip redundant "thinking".
        if (stage === "thinking") return false;
      }
      if (!this.isAllowed()) {
        this.closed = true;
        return false;
      }
      const card = buildFeishuProgressCardPayload({ stage, body, assistantName: this.assistantName });
      if (!this.cardMessageId) {
        if (this.cardCreationFailed) return false;
        try {
          const res = await this.api.replyInteractiveCard(this.messageId, card, {
            ...(this.pinThread ? { replyInThread: true } : {}),
            uuid: buildFeishuReplyUuid("progress", this.bindingId, this.messageId, "card"),
          });
          const mid = typeof res?.messageId === "string" ? res.messageId.trim() : "";
          if (!mid || (this.expectedThreadId && res?.threadId && res.threadId !== this.expectedThreadId)) {
            this.cardCreationFailed = true;
            return false;
          }
          this.cardMessageId = mid;
          if (res?.threadId) this.cardThreadId = res.threadId;
          this.currentRank = rank;
          this.currentStage = stage;
          this.onStageApplied?.(stage, mid);
          return true;
        } catch {
          this.cardCreationFailed = true;
          return false;
        }
      }
      try {
        const patched = await this.api.patchInteractiveCard(this.cardMessageId, card);
        if (!patched.ok) return false;
        this.currentRank = rank;
        this.currentStage = stage;
        this.onStageApplied?.(stage, this.cardMessageId);
        return true;
      } catch {
        return false;
      }
    });
    this.serial = run.then(() => {}, () => {});
    return run;
  }

  /**
   * Finalizes the turn with the final answer:
   * - If a progress card was posted, updates that SAME card in-place with chunk 1 (and pins chunks 2..N).
   * - Otherwise replies directly in-place with `replyTextMessage` (preserving short-turn zero-card ergonomics).
   */
  async finalizeAnswer(input: {
    text: string;
    active?: () => boolean;
    uuidForChunk: (chunkIndex: number) => string;
    maxChunks?: number;
  }): Promise<FeishuGuardedDeliveryReceipt> {
    this.disarmTimer();
    await this.serial;

    const checkLive = () => input.active?.() !== false && this.isAllowed();
    if (this.currentRank >= 3) {
      return { ok: false, suppressed: true, sentChunks: 0, totalChunks: 0 };
    }
    this.currentRank = 3;
    this.currentStage = "answer";
    this.closed = true;

    if (!checkLive()) {
      return { ok: false, suppressed: true, sentChunks: 0, totalChunks: 0 };
    }
    const chunks = splitFeishuReplyChunks(input.text.trim());
    if (chunks.length === 0) {
      if (this.cardMessageId && this.supportsInteractiveCards()) {
        await this.patchTerminalCard("settled", PUBLIC_SAFE_SETTLED_BODY);
      }
      return { ok: false, suppressed: true, sentChunks: 0, totalChunks: 0 };
    }
    if (input.maxChunks !== undefined && chunks.length > input.maxChunks) {
      if (this.cardMessageId && this.supportsInteractiveCards()) {
        await this.patchTerminalCard("failed", PUBLIC_SAFE_FAILURE_BODY);
      }
      return { ok: false, sentChunks: 0, totalChunks: chunks.length, error: "feishu_reply_too_many_chunks" };
    }

    let firstMessageId = "";
    let firstThreadId = this.cardThreadId;
    let sentChunks = 0;
    let startChunkIndex = 0;
    let usedProgressCard = false;

    if (this.cardMessageId && typeof this.api.patchInteractiveCard === "function") {
      const card = buildFeishuProgressCardPayload({
        stage: "answer",
        body: chunks[0]!,
        assistantName: this.assistantName,
      });
      try {
        const patched = await this.api.patchInteractiveCard(this.cardMessageId, card);
        if (!patched.ok) {
          const isExplicitRejection = (patched as { rejected?: boolean }).rejected === true;
          return {
            ok: false,
            ...(isExplicitRejection ? {} : { unverified: true }),
            externalMessageId: this.cardMessageId,
            sentChunks: 0,
            totalChunks: chunks.length,
            usedProgressCard: true,
            error: patched.error || (isExplicitRejection ? "feishu_progress_card_patch_rejected" : "feishu_progress_card_patch_failed"),
          };
        }
        firstMessageId = this.cardMessageId;
        sentChunks = 1;
        startChunkIndex = 1;
        usedProgressCard = true;
        this.onStageApplied?.("answer", this.cardMessageId);
      } catch (err) {
        const info = classifyFeishuApiFailure(err);
        return {
          ok: false,
          ...(info.rejected ? {} : { unverified: true }),
          externalMessageId: this.cardMessageId,
          sentChunks: 0,
          totalChunks: chunks.length,
          usedProgressCard: true,
          error: info.message,
        };
      }
    }

    try {
      for (let i = startChunkIndex; i < chunks.length; i += 1) {
        if (!checkLive()) {
          return sentChunks > 0
            ? {
                ok: false,
                unverified: true,
                ...(firstMessageId ? { externalMessageId: firstMessageId } : {}),
                ...(firstThreadId ? { externalThreadId: firstThreadId } : {}),
                sentChunks,
                totalChunks: chunks.length,
                usedProgressCard,
                error: "delivery_interrupted_after_partial_send",
              }
            : { ok: false, suppressed: true, sentChunks: 0, totalChunks: chunks.length };
        }
        const res: FeishuReplyMessageResult = await this.api.replyTextMessage(this.messageId, chunks[i]!, {
          ...(this.pinThread ? { replyInThread: true } : {}),
          uuid: input.uuidForChunk(i),
        });
        const chunkMsgId = typeof res?.messageId === "string" ? res.messageId.trim() : "";
        if (!chunkMsgId) {
          return {
            ok: false,
            unverified: true,
            ...(firstMessageId ? { externalMessageId: firstMessageId } : {}),
            sentChunks,
            totalChunks: chunks.length,
            usedProgressCard,
            error: i === 0 ? "feishu_missing_receipt_message_id" : `feishu_chunk_${i + 1}_missing_receipt_message_id`,
          };
        }
        if (this.expectedThreadId && res?.threadId && res.threadId !== this.expectedThreadId) {
          return {
            ok: false,
            unverified: true,
            externalMessageId: firstMessageId || chunkMsgId,
            externalThreadId: res.threadId,
            sentChunks: sentChunks + 1,
            totalChunks: chunks.length,
            usedProgressCard,
            error: "feishu_thread_mismatch_ack",
          };
        }
        if (!firstMessageId) firstMessageId = chunkMsgId;
        if (!firstThreadId && res?.threadId) firstThreadId = res.threadId;
        sentChunks += 1;
      }
      return {
        ok: true,
        externalMessageId: firstMessageId,
        ...(firstThreadId ? { externalThreadId: firstThreadId } : {}),
        sentChunks,
        totalChunks: chunks.length,
        usedProgressCard,
      };
    } catch (err) {
      const info = classifyFeishuApiFailure(err);
      const unverified = sentChunks > 0 || !info.rejected;
      return {
        ok: false,
        ...(unverified ? { unverified: true } : {}),
        ...(firstMessageId ? { externalMessageId: firstMessageId } : {}),
        sentChunks,
        totalChunks: chunks.length,
        usedProgressCard,
        error: info.message,
      };
    }
  }

  /** Safely closes an already-posted progress card for silent/empty/approval turns without ever creating a new message or leaking drafts. */
  async finalizeSilent(kind: "silent" | "empty" | "pending_approval"): Promise<boolean> {
    this.disarmTimer();
    await this.serial;
    if (this.currentRank >= 3) return false;
    const stage: FeishuProgressStage = kind === "pending_approval" ? "pending_approval" : "settled";
    this.currentRank = 3;
    this.currentStage = stage;
    this.closed = true;
    if (!this.cardMessageId || typeof this.api.patchInteractiveCard !== "function" || !this.isAllowed()) return false;
    return this.patchTerminalCard(stage, kind === "pending_approval" ? PUBLIC_SAFE_APPROVAL_BODY : PUBLIC_SAFE_SETTLED_BODY);
  }

  /**
   * Handles turn failure cleanly (fenced by `isAllowed`):
   * - If a progress card was posted, updates that SAME card in-place to a fixed safe failure notice.
   * - Otherwise (natural plain-text chat mode), when `opts?.sendTextFallback` is true, sends one
   *   concise, public-safe plain-text notice via `replyTextMessage` so the user is never left hanging.
   * NEVER exposes raw internal errors, stack traces, or exception strings.
   */
  async finalizeFailure(opts?: { rawError?: string; sendTextFallback?: boolean }): Promise<boolean> {
    this.disarmTimer();
    await this.serial;
    if (this.currentRank >= 3) return false;
    this.currentRank = 3;
    this.currentStage = "failed";
    this.closed = true;
    if (!this.isAllowed()) return false;
    if (this.cardMessageId && typeof this.api.patchInteractiveCard === "function") {
      const patched = await this.patchTerminalCard("failed", PUBLIC_SAFE_FAILURE_BODY);
      if (patched || !opts?.sendTextFallback) return patched;
    }
    if (!opts?.sendTextFallback || typeof this.api.replyTextMessage !== "function") return false;
    try {
      const res = await this.api.replyTextMessage(
        this.messageId,
        formatPublicSafeFeishuFailureText(opts.rawError),
        {
          ...(this.pinThread ? { replyInThread: true } : {}),
          uuid: buildFeishuReplyUuid("fail", this.bindingId, this.messageId, "0"),
        },
      );
      return Boolean(typeof res?.messageId === "string" && res.messageId.trim());
    } catch {
      return false;
    }
  }

  private async patchTerminalCard(stage: FeishuProgressStage, safeBody: string): Promise<boolean> {
    const card = buildFeishuProgressCardPayload({
      stage,
      body: safeBody,
      assistantName: this.assistantName,
    });
    try {
      const patched = await this.api.patchInteractiveCard(this.cardMessageId, card);
      if (patched.ok) this.onStageApplied?.(stage, this.cardMessageId);
      return patched.ok;
    } catch {
      return false;
    }
  }

  /** Closes the controller cleanly without sending any extra Feishu traffic (e.g. silent/taken-over turn). */
  cancel(): void {
    this.disarmTimer();
    this.currentRank = 3;
    this.closed = true;
  }

  get postedCardMessageId(): string {
    return this.cardMessageId;
  }

  get stage(): FeishuProgressStage | null {
    return this.currentStage;
  }
}

/**
 * Best-effort terminal settlement for a previously posted "等待主人确认" progress card
 * after owner approval resolution (`sent` / `rejected` / `unverified`). Never sends a new
 * message and never leaks approval draft contents or internal diagnostics.
 */
export async function settleFeishuApprovalProgressCard(input: {
  api: FeishuApiClient;
  cardMessageId: string;
  assistantName?: string;
  outcome: "sent" | "rejected" | "unverified";
}): Promise<boolean> {
  const cardId = input.cardMessageId.trim();
  if (!cardId || typeof input.api.patchInteractiveCard !== "function") return false;
  const stage: FeishuProgressStage =
    input.outcome === "sent" ? "answer" : input.outcome === "rejected" ? "cancelled" : "unverified";
  const body =
    input.outcome === "sent"
      ? PUBLIC_SAFE_APPROVAL_SENT_BODY
      : input.outcome === "rejected"
        ? PUBLIC_SAFE_APPROVAL_CANCELLED_BODY
        : PUBLIC_SAFE_APPROVAL_UNVERIFIED_BODY;
  const card = buildFeishuProgressCardPayload({ stage, body, assistantName: input.assistantName });
  try {
    return (await input.api.patchInteractiveCard(cardId, card)).ok;
  } catch {
    return false;
  }
}
