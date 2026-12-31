/**
 * Pure domain engine + locked Relay retry client for mobile reply recovery and cross-day date dividers.
 */
import * as protocol from "@herdr-pocket/protocol";
import {
  BOT_DIRECT_ROOM_PATH,
  botRoomRetryPath,
  stripRedundantChannelPrefix,
  unwrapPastedContent,
  type AssistantConfigView,
  type AssistantItem,
  type BotRoomRetryRequest,
  type BotRoomRetryResponse,
  type BotTurnFailureCode,
  type ModelRef,
} from "@herdr-pocket/protocol";
import { loadToken } from "./auth";
import { assistantRequest, buildMobileAssistantSourceDeviceHint, useAssistant } from "./assistant";
import * as assistantConfigMod from "./assistantConfig";
import type { Row } from "./chatFold";
import { isMockServer } from "./mockFlag";
import {
  createMobileBotRoomMessageRequestId,
  isMobileBotRoomStopped,
  isStaleMobileRoomMetadata,
  normalizeBotRoom,
  startMobileBotRoomMessageSync,
  useMobileBotCollaboration,
  type BotRoomMessage,
  type BotRoomRecord,
  type BotRoomRunStatus,
} from "./mobileBotCollaborationClient";
import { useSettings } from "./store";

const RECOVERY_REQUEST_TIMEOUT_MS = 12_000;
const SHORT_RECEIPT_MAX_CHARS = 320;
const SHORT_FAILURE_STUB_MAX_CHARS = 220;

export type MobileFailureKind = "failed" | "stopped" | "rate_limited" | "unverified";

export type MobileReplyOutcome =
  | { readonly kind: "ok" }
  | {
      readonly kind: MobileFailureKind;
      readonly badgeLabel: string;
      readonly headline: string;
      readonly detail: string;
      readonly canRetry: true;
      readonly canSwitchModelRetry: true;
      readonly hideNormalActions: true;
    };

export type { BotRoomRetryRequest, BotRoomRetryResponse, BotTurnFailureCode };
export { botRoomRetryPath };

const BOT_TURN_FAILURE_CODE_SET: ReadonlySet<string> = new Set<BotTurnFailureCode>([
  "empty_reply", "stopped", "rate_limited_429", "timeout", "auth", "denied",
  "unknown_model", "offline", "local_error", "cloud_error", "unverified",
]);

/** Runtime guard delegating to `@herdr-pocket/protocol`'s `isBotTurnFailureCode` when present. */
export function isMobileBotTurnFailureCode(raw: unknown): raw is BotTurnFailureCode {
  const protoGuard = (protocol as { isBotTurnFailureCode?: (v: unknown) => v is BotTurnFailureCode }).isBotTurnFailureCode;
  if (typeof protoGuard === "function") return protoGuard(raw);
  return typeof raw === "string" && BOT_TURN_FAILURE_CODE_SET.has(raw);
}

export interface MobileReplyClassificationInput {
  readonly role?: string;
  readonly text?: string | null;
  readonly error?: boolean;
  readonly stopped?: boolean;
  readonly aborted?: boolean;
  readonly stopReason?: string | null;
  readonly status?: string | null;
  readonly runStatus?: BotRoomRunStatus | string | null;
  readonly failureCode?: BotTurnFailureCode | string | null;
  readonly failureReason?: string | null;
  readonly streaming?: boolean;
  readonly hasAction?: boolean;
  readonly hasNotice?: boolean;
}

const RATE_LIMIT_RE = /(?:\bhttp\s*429\b|\b429\b|too\s+many\s+requests|rate[ _-]?limit|请求过于频繁|触发限流|限流中|配额(?:不足|已用尽)|insufficient_quota)/i;
const EXACT_FAILED_RECEIPT_RE = /(?:未收到有效回复|这次模型没能给出答复|本轮回复未能完成|模型未能给出有效回复)/;
const EXACT_STOPPED_RECEIPT_RE = /(?:本次回复已停止|本轮回复已停止|当前回复已停止|回复已停止|已停止本次回复|已停止当前回复|本轮回复已中断)/;
const EXACT_UNVERIFIED_RECEIPT_RE = /(?:服务中断[，,]?\s*无法确认本次回复|无法确认本次回复|未自动重发[。.]?\s*请先核对记录)/;
const SHORT_FAILURE_PREFIX_RE = /^(?:出错了|请求失败|模型调用失败|调用模型失败|上游返回错误|服务暂不可用|网络连接超时|连接超时|请求超时)(?:[：:，,（(\s!！。.]|$)/;

const FAILURE_OUTCOME_COPY: Record<MobileFailureKind, { readonly badgeLabel: string; readonly headline: string; readonly fallbackDetail: string }> = {
  rate_limited: { badgeLabel: "限流 429", headline: "请求触发限流 (429)", fallbackDetail: "当前模型请求频率受限，可直接重试或切换其他模型重试。" },
  stopped: { badgeLabel: "已停止", headline: "本次回复已停止", fallbackDetail: "本次回复已停止，可直接原地重试或换模型继续。" },
  unverified: { badgeLabel: "待核实", headline: "本次回复状态待核实", fallbackDetail: "服务中断，无法确认本次回复，未自动重发。核对后可手动重试。" },
  failed: { badgeLabel: "回复失败", headline: "未收到有效回复", fallbackDetail: "未收到有效回复，请重试或切换模型后重试。" },
};

function makeFailureOutcome(kind: MobileFailureKind, detail: string): Exclude<MobileReplyOutcome, { kind: "ok" }> {
  const copy = FAILURE_OUTCOME_COPY[kind];
  return {
    kind,
    badgeLabel: copy.badgeLabel,
    headline: copy.headline,
    detail: detail || copy.fallbackDetail,
    canRetry: true,
    canSwitchModelRetry: true,
    hideNormalActions: true,
  };
}

/**
 * Classifies an assistant / collaboration bot / agent reply so failure, stopped, 429 rate-limited,
 * and unverified receipts are NEVER rendered as ordinary success bubbles.
 */
export function classifyMobileReplyOutcome(input: MobileReplyClassificationInput): MobileReplyOutcome {
  if (input.streaming || input.hasAction || input.hasNotice || input.role === "user") {
    return { kind: "ok" };
  }
  const text = (input.text ?? "").trim();
  const reason = (input.failureReason ?? "").trim();
  const combined = [reason, text].filter(Boolean).join(" ").trim();
  const status = (typeof input.runStatus === "string" ? input.runStatus : typeof input.status === "string" ? input.status : "").trim().toLowerCase();
  const stopReason = typeof input.stopReason === "string" ? input.stopReason.trim().toLowerCase() : "";
  const code = isMobileBotTurnFailureCode(input.failureCode) ? input.failureCode : null;

  if (input.stopped === true || input.aborted === true || stopReason === "user_stopped" || stopReason === "stopped" || stopReason === "aborted") {
    return makeFailureOutcome("stopped", text || reason);
  }
  if (code === "rate_limited_429") return makeFailureOutcome("rate_limited", text || reason);
  if (code === "stopped") return makeFailureOutcome("stopped", text || reason);
  if (code === "unverified") return makeFailureOutcome("unverified", text || reason);
  if (code) return makeFailureOutcome("failed", text || reason);

  if (status === "stopped") return makeFailureOutcome("stopped", text || reason);
  if (status === "unverified") return makeFailureOutcome("unverified", text || reason);
  if (status === "failed") {
    return makeFailureOutcome(RATE_LIMIT_RE.test(combined) ? "rate_limited" : "failed", text || reason);
  }
  if (input.error === true) {
    if (EXACT_STOPPED_RECEIPT_RE.test(combined)) return makeFailureOutcome("stopped", text || reason);
    if (EXACT_UNVERIFIED_RECEIPT_RE.test(combined)) return makeFailureOutcome("unverified", text || reason);
    if (RATE_LIMIT_RE.test(combined)) return makeFailureOutcome("rate_limited", text || reason);
    return makeFailureOutcome("failed", text || reason);
  }
  if (!text) return { kind: "ok" };

  // Never misclassify long prose / code discussions that incidentally mention "429" or "停止".
  const hasCodeFence = text.includes("```");
  if (!hasCodeFence && text.length <= SHORT_RECEIPT_MAX_CHARS) {
    if (EXACT_STOPPED_RECEIPT_RE.test(text)) return makeFailureOutcome("stopped", text);
    if (EXACT_UNVERIFIED_RECEIPT_RE.test(text)) return makeFailureOutcome("unverified", text);
    if (EXACT_FAILED_RECEIPT_RE.test(text)) {
      return makeFailureOutcome(RATE_LIMIT_RE.test(text) ? "rate_limited" : "failed", text);
    }
    if (RATE_LIMIT_RE.test(text)) return makeFailureOutcome("rate_limited", text);
    if (text.length <= SHORT_FAILURE_STUB_MAX_CHARS && SHORT_FAILURE_PREFIX_RE.test(text)) {
      return makeFailureOutcome("failed", text);
    }
  }
  return { kind: "ok" };
}

// ---------------------------------------------------------------------------
// Original Prompt Resolvers & Idempotency Guard
// ---------------------------------------------------------------------------

export interface BotRoomRetrySource {
  readonly userMessageId: string;
  readonly runId?: string;
  readonly promptText: string;
}

export interface MainAssistantRetrySource {
  readonly userItemId: string;
  readonly promptText: string;
  readonly attachments?: AssistantItem["attachments"];
  readonly hasAttachments: boolean;
}

/** Resolves the exact anchored original user message + runId for a failed/stopped/unverified bot-room receipt. */
export function findRetrySourceForBotRoomMessage(
  messages: readonly BotRoomMessage[],
  targetMsg: BotRoomMessage,
): BotRoomRetrySource | null {
  const replyTo = targetMsg.replyToMessageId?.trim();
  if (replyTo) {
    const linked = messages.find((m) => m.role === "user" && (m.messageId === replyTo || m.id === replyTo));
    if (!linked || !linked.text.trim()) return null;
    if (targetMsg.sequence && linked.sequence && linked.sequence >= targetMsg.sequence) return null;
    return {
      userMessageId: linked.messageId || linked.id,
      runId: targetMsg.runId || linked.runId || undefined,
      promptText: linked.text.trim(),
    };
  }
  const targetRunId = targetMsg.runId?.trim();
  if (targetRunId) {
    const linkedByRun = messages.find((m) => m.role === "user" && m.runId === targetRunId && m.text.trim());
    if (linkedByRun) {
      return {
        userMessageId: linkedByRun.messageId || linkedByRun.id,
        runId: targetRunId,
        promptText: linkedByRun.text.trim(),
      };
    }
  }
  return null;
}

/**
 * Resolves the exact immediately preceding user turn for a failed/stopped Main Assistant receipt.
 * Returns `null` if the receipt is no longer present, and never skips over a media-only user turn
 * to grab an unrelated earlier text message.
 */
export function findRetrySourcePromptForAssistantItem(
  items: readonly AssistantItem[],
  targetItemId: string,
): MainAssistantRetrySource | null {
  const idx = items.findIndex((it) => it.id === targetItemId);
  if (idx < 0) return null;
  if (items[idx]!.role === "user") return null;
  for (let i = idx - 1; i >= 0; i -= 1) {
    const cand = items[i]!;
    if (cand.role !== "user") continue;
    const clean = stripRedundantChannelPrefix(cand.text || "", cand.origin).trim();
    const attachments = cand.attachments?.length ? cand.attachments : undefined;
    if (!clean && !attachments) return null;
    return {
      userItemId: cand.id,
      promptText: clean,
      ...(attachments ? { attachments } : {}),
      hasAttachments: Boolean(attachments?.length),
    };
  }
  return null;
}

/**
 * Resolves the nearest preceding user prompt in an inverted Agent Chat row list
 * (`index 0` is newest, so older preceding user turns live at indices `> targetIdx`).
 */
export function findRetrySourcePromptForChatRows(
  rowsInverted: readonly Row[],
  targetRowId: string,
): { readonly userRowId: string; readonly promptText: string } | null {
  const idx = rowsInverted.findIndex((r) => r.id === targetRowId);
  if (idx < 0) return null;
  for (let i = idx + 1; i < rowsInverted.length; i += 1) {
    const cand = rowsInverted[i]!;
    if (cand.type === "user") {
      const clean = unwrapPastedContent(cand.text).text.trim();
      if (clean) return { userRowId: cand.id, promptText: clean };
    } else if (cand.type === "pending" && cand.text.trim()) {
      return { userRowId: cand.id, promptText: cand.text.trim() };
    }
  }
  return null;
}

export interface MobileRetryIdempotencyGuard {
  readonly isInFlight: (key: string) => boolean;
  readonly begin: (key: string) => boolean;
  readonly end: (key: string) => void;
  readonly reset: () => void;
}

/** Deterministic per-target in-flight lock preventing duplicate retry requests on rapid double-taps. */
export function createMobileRetryIdempotencyGuard(): MobileRetryIdempotencyGuard {
  const active = new Set<string>();
  return {
    isInFlight: (key: string) => active.has(key),
    begin: (key: string) => {
      if (!key || active.has(key)) return false;
      active.add(key);
      return true;
    },
    end: (key: string) => {
      active.delete(key);
    },
    reset: () => {
      active.clear();
    },
  };
}

const botRoomRetryGuard = createMobileRetryIdempotencyGuard();
const pendingBotRoomRetryRequestIdByKey = new Map<string, string>();
const mainRetryStateByTarget = new Map<string, { readonly status: "in_flight" | "accepted" | "unknown_delivery"; readonly saveHash: string }>();
const roomDraftTextByVersionRef = new WeakMap<{ current: number }, string>();
let mainRetryNonce = 0;

export function resetMobileRetryGuards(): void {
  botRoomRetryGuard.reset();
  pendingBotRoomRetryRequestIdByKey.clear();
  mainRetryStateByTarget.clear();
}

export function recordMobileRoomDraftText(versionRef: { current: number }, text: string): void {
  roomDraftTextByVersionRef.set(versionRef, text);
}

export function canSafelyPrefillMobileRoomDraft(opts: {
  readonly versionRef: { current: number };
  readonly activeRoomIdRef: { current: string | null };
  readonly originRoomId: string;
  readonly originVersion: number;
}): boolean {
  if (opts.activeRoomIdRef.current !== opts.originRoomId) return false;
  if (opts.versionRef.current !== opts.originVersion) return false;
  return (roomDraftTextByVersionRef.get(opts.versionRef) ?? "").trim().length === 0;
}

// ---------------------------------------------------------------------------
// Model Switch Choices & Ordering
// ---------------------------------------------------------------------------

export type MobileModelSwitchChoice =
  | {
      readonly key: "follow_main";
      readonly kind: "follow_main";
      readonly label: string;
      readonly subtitle: string;
      readonly isCurrent: boolean;
    }
  | {
      readonly key: string;
      readonly kind: "cloud";
      readonly providerId: string;
      readonly model: string;
      readonly label: string;
      readonly subtitle: string;
      readonly isCurrent: boolean;
    };

export function buildMobileModelSwitchChoices(
  config: AssistantConfigView | null | undefined,
  opts?: {
    readonly includeFollowMain?: boolean;
    readonly currentMode?: "follow_main" | "cloud" | "acp";
    readonly currentProviderId?: string | null;
    readonly currentModel?: string | null;
  },
): MobileModelSwitchChoice[] {
  const choices: MobileModelSwitchChoice[] = [];
  if (opts?.includeFollowMain) {
    const mainRef = config?.models?.[0];
    const mainLabel = mainRef ? `${mainRef.model}` : "主助理当前模型";
    choices.push({
      key: "follow_main",
      kind: "follow_main",
      label: "跟随主助理模型",
      subtitle: mainLabel,
      isCurrent: opts.currentMode === "follow_main",
    });
  }
  const seen = new Set<string>();
  const currentModelNorm = (opts?.currentModel ?? "").trim();
  const currentProvNorm = (opts?.currentProviderId ?? "").trim();
  const providersById = new Map((config?.providers ?? []).map((pr) => [pr.id, pr]));
  for (const m of config?.models ?? []) {
    const key = `${m.provider}:${m.model}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const prov = providersById.get(m.provider);
    const isCurrent =
      opts?.currentMode !== "follow_main" &&
      Boolean(currentModelNorm) &&
      m.model === currentModelNorm &&
      (!currentProvNorm || m.provider === currentProvNorm);
    choices.push({
      key,
      kind: "cloud",
      providerId: m.provider,
      model: m.model,
      label: m.model,
      subtitle: assistantConfigMod.providerName ? assistantConfigMod.providerName(prov, m.provider) : (prov?.label || m.provider),
      isCurrent,
    });
  }
  return choices;
}

/** Moves the selected model to primary (index 0) while preserving all fallback models. */
export function reorderAssistantModelsForSwitch(models: readonly ModelRef[], target: ModelRef): ModelRef[] {
  const rest = models.filter((m) => !(m.provider === target.provider && m.model === target.model));
  return [{ provider: target.provider, model: target.model }, ...rest];
}

// ---------------------------------------------------------------------------
// Locked Relay Collaboration Retry & Model Switch Client
// ---------------------------------------------------------------------------

type BotRoomRetryWireResponse = Partial<BotRoomRetryResponse> & { readonly reused?: boolean; readonly error?: unknown };

export type MobileBotRoomRetryResult =
  | { readonly ok: true; readonly room: BotRoomRecord | null; readonly runId?: string; readonly reused: boolean }
  | { readonly ok: false; readonly deduplicated: true; readonly message: string }
  | { readonly ok: false; readonly status: number; readonly busyOrConflict: true; readonly message: string }
  | {
      readonly ok: false;
      readonly status: number;
      readonly legacyUnsupported: true;
      readonly fallbackPrompt: string;
      readonly message: string;
    }
  | { readonly ok: false; readonly status?: number; readonly message: string };

export interface RetryMobileBotRoomOptions {
  readonly messageId: string;
  readonly runId?: string;
  readonly fallbackPrompt: string;
  readonly requestId?: string;
  readonly server?: string;
  readonly token?: string;
  readonly fetchImpl?: typeof fetch;
}

function asRec(v: unknown): Record<string, unknown> | null {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}
function cleanStr(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}

async function recoveryHttpJson<T>(
  path: string,
  init: { method: "GET" | "POST" | "PATCH"; body?: unknown },
  opts?: { server?: string; token?: string; fetchImpl?: typeof fetch },
): Promise<{ ok: boolean; status: number; data: T | null }> {
  const server = (opts?.server ?? useSettings.getState().server ?? "").replace(/\/+$/, "");
  if (!server) return { ok: false, status: 0, data: null };
  const token = opts?.token ?? (await loadToken());
  const fetchFn = opts?.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), RECOVERY_REQUEST_TIMEOUT_MS);
  try {
    const hasBody = init.method !== "GET" && init.body !== undefined;
    const res = await fetchFn(`${server}${path}`, {
      method: init.method,
      headers: {
        ...(hasBody ? { "content-type": "application/json" } : {}),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      ...(hasBody ? { body: JSON.stringify(init.body) } : {}),
      signal: controller.signal,
    });
    const data = (await res.json().catch(() => null)) as T | null;
    return { ok: res.ok, status: res.status, data };
  } finally {
    clearTimeout(timer);
  }
}

function mergeRoomMetadataMonotonic(prev: BotRoomRecord, incoming: BotRoomRecord): BotRoomRecord {
  if (isStaleMobileRoomMetadata(prev, incoming)) return prev;
  const busy = incoming.busy !== undefined ? incoming.busy : isMobileBotRoomStopped(incoming) ? false : prev.busy;
  return { ...prev, ...incoming, ...(busy !== undefined ? { busy } : {}) };
}

export async function retryMobileBotRoomMessage(
  roomId: string,
  opts: RetryMobileBotRoomOptions,
): Promise<MobileBotRoomRetryResult> {
  const cleanRoomId = roomId.trim();
  const cleanMessageId = opts.messageId.trim();
  const cleanRunId = opts.runId?.trim() || undefined;
  if (!cleanRoomId || !cleanMessageId) {
    return { ok: false, message: "找不到对应的原提问记录，无法原地重试" };
  }
  const guardKey = `${cleanRoomId}:${cleanMessageId}:${cleanRunId ?? ""}`;
  if (!botRoomRetryGuard.begin(guardKey)) {
    return { ok: false, deduplicated: true, message: "已在重试该条回复，请稍候" };
  }
  try {
    const server = opts.server ?? useSettings.getState().server;
    if (!server) return { ok: false, status: 0, message: "尚未连接服务器，请检查网络后重试" };
    if (isMockServer(server)) {
      const cur = useMobileBotCollaboration.getState().rooms.find((r) => r.roomId === cleanRoomId) ?? null;
      return { ok: true, room: cur, runId: `mock-retry-${Date.now()}`, reused: false };
    }
    if (!cleanRunId) {
      return {
        ok: false,
        status: 404,
        legacyUnsupported: true,
        fallbackPrompt: opts.fallbackPrompt.trim(),
        message: "该历史消息缺少运行编号，已将原问题回填到输入框",
      };
    }
    const requestId =
      opts.requestId?.trim() ||
      pendingBotRoomRetryRequestIdByKey.get(guardKey) ||
      createMobileBotRoomMessageRequestId(cleanRoomId);
    pendingBotRoomRetryRequestIdByKey.set(guardKey, requestId);
    const body: BotRoomRetryRequest = { requestId, messageId: cleanMessageId, runId: cleanRunId };
    const res = await recoveryHttpJson<BotRoomRetryWireResponse>(
      botRoomRetryPath(cleanRoomId),
      { method: "POST", body },
      opts,
    );
    if (res.status === 404 || res.status === 405) {
      pendingBotRoomRetryRequestIdByKey.delete(guardKey);
      return {
        ok: false,
        status: res.status,
        legacyUnsupported: true,
        fallbackPrompt: opts.fallbackPrompt.trim(),
        message: "当前服务器版本暂不支持原地重试，已将原问题回填到输入框",
      };
    }
    if (res.status === 409) {
      pendingBotRoomRetryRequestIdByKey.delete(guardKey);
      const errRec = asRec(res.data?.error);
      const errMsg = cleanStr(errRec?.message) || cleanStr(res.data?.error) || "该助理正在处理中或已发起重试，请稍候";
      return { ok: false, status: 409, busyOrConflict: true, message: errMsg };
    }
    if (!res.ok) {
      if (res.status >= 400 && res.status < 500) pendingBotRoomRetryRequestIdByKey.delete(guardKey);
      const errRec = asRec(res.data?.error);
      const errMsg = cleanStr(errRec?.message) || cleanStr(res.data?.error) || `原地重试失败 (${res.status})`;
      return { ok: false, status: res.status, message: errMsg };
    }
    pendingBotRoomRetryRequestIdByKey.delete(guardKey);
    const updatedRoom = normalizeBotRoom(res.data?.room);
    const nextRunId = cleanStr(res.data?.runId) || undefined;
    if (updatedRoom) {
      useMobileBotCollaboration.setState((s) => ({
        rooms: s.rooms.map((r) => (r.roomId === cleanRoomId ? mergeRoomMetadataMonotonic(r, updatedRoom) : r)),
      }));
    }
    if (!opts.fetchImpl) {
      startMobileBotRoomMessageSync(cleanRoomId);
    }
    return { ok: true, room: updatedRoom, runId: nextRunId, reused: res.data?.reused === true };
  } catch (err) {
    return { ok: false, message: (err as Error).message || "重试请求发送失败，请检查网络" };
  } finally {
    botRoomRetryGuard.end(guardKey);
  }
}

/** Updates a collaboration bot's execution model with current `revision` via `GET` -> `PATCH /profile`. */
export async function patchMobileCollabBotModel(
  botId: string,
  choice: MobileModelSwitchChoice,
  opts?: { revision?: string; server?: string; token?: string; fetchImpl?: typeof fetch },
): Promise<{ ok: true } | { ok: false; message: string }> {
  const cleanBotId = botId.trim();
  if (!cleanBotId) return { ok: false, message: "未找到对应的协作助理" };
  const server = opts?.server ?? useSettings.getState().server;
  if (!server) return { ok: false, message: "尚未连接服务器" };
  if (isMockServer(server)) return { ok: true };
  const profilePath = `${BOT_DIRECT_ROOM_PATH}/${encodeURIComponent(cleanBotId)}/profile`;
  try {
    let revision = opts?.revision?.trim() || "";
    if (!revision) {
      const readRes = await recoveryHttpJson<{ profile?: { revision?: unknown }; error?: unknown }>(
        profilePath,
        { method: "GET" },
        opts,
      );
      if (!readRes.ok) {
        const errRec = asRec(readRes.data?.error);
        return { ok: false, message: cleanStr(errRec?.message) || `读取协作助理档案失败 (${readRes.status})` };
      }
      revision = cleanStr(asRec(readRes.data?.profile)?.revision);
    }
    const payload =
      choice.kind === "follow_main"
        ? { executionMode: "follow_main" as const, ...(revision ? { revision } : {}) }
        : { executionMode: "cloud" as const, providerId: choice.providerId, model: choice.model, ...(revision ? { revision } : {}) };
    const res = await recoveryHttpJson<{ error?: unknown }>(profilePath, { method: "PATCH", body: payload }, opts);
    if (!res.ok) {
      const errRec = asRec(res.data?.error);
      return { ok: false, message: cleanStr(errRec?.message) || `切换协作助理模型失败 (${res.status})` };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, message: (err as Error).message || "切换协作助理模型失败" };
  }
}

/**
 * Switches a direct collaboration bot's model and triggers the locked in-place retry.
 * Group rooms are rejected before touching global main-assistant model config.
 */
export async function switchModelAndRetryBotRoomMessage(
  room: Pick<BotRoomRecord, "roomId" | "kind" | "directBotId">,
  choice: MobileModelSwitchChoice,
  retryOpts: RetryMobileBotRoomOptions & { revision?: string; configModels?: readonly ModelRef[] },
): Promise<MobileBotRoomRetryResult> {
  if (room.kind !== "direct" || !room.directBotId) {
    return { ok: false, status: 403, message: "仅直聊房间支持换模型原地重试，群聊不会修改主助理模型" };
  }
  const patched = await patchMobileCollabBotModel(room.directBotId, choice, retryOpts);
  if (!patched.ok) return { ok: false, message: patched.message };
  return retryMobileBotRoomMessage(room.roomId, retryOpts);
}

/**
 * Idempotent Main Assistant retry with strict busy/media/unknown-delivery protection:
 * never strips images, never interrupts an unrelated active turn, and never re-posts blindly
 * after server acceptance or transport disconnect.
 */
export async function retryMainAssistantTurn(opts: {
  readonly targetItemId: string;
  readonly promptText: string;
  readonly attachments?: AssistantItem["attachments"];
  readonly hasAttachments?: boolean;
  readonly server?: string;
}): Promise<{ ok: true } | { ok: false; deduplicated?: true; message: string }> {
  const prompt = opts.promptText.trim();
  const targetId = opts.targetItemId.trim();
  const hasAttachments = Boolean(opts.hasAttachments || opts.attachments?.length);
  if (!targetId || (!prompt && !hasAttachments)) return { ok: false, message: "未找到可重试的原提问内容" };
  if (hasAttachments) {
    return { ok: false, message: "原消息包含图片或附件，暂不支持直接重试，请重新附带图片发送" };
  }
  const prior = mainRetryStateByTarget.get(targetId);
  if (prior?.status === "in_flight" || prior?.status === "accepted") {
    return { ok: false, deduplicated: true, message: "该条回复已发起重试，请稍候" };
  }
  if (prior?.status === "unknown_delivery") {
    return { ok: false, deduplicated: true, message: "上次重试可能已被服务器受理，为避免重复发送，请先刷新核对记录" };
  }
  if (useAssistant.getState().busy) {
    return { ok: false, message: "助理正在处理其他任务，请等待当前任务完成后再重试" };
  }
  const server = opts.server ?? useSettings.getState().server;
  if (!server) return { ok: false, message: "还没连上服务器" };
  const sourceDevice = buildMobileAssistantSourceDeviceHint();
  if (isMockServer(server)) {
    (await import("./mock")).mockAssistant.say(prompt, sourceDevice);
    return { ok: true };
  }
  const saveHash = `mretry:${targetId}:${++mainRetryNonce}`;
  mainRetryStateByTarget.set(targetId, { status: "in_flight", saveHash });
  useAssistant.setState((prev) => (prev.busy ? prev : { busy: true, busyLabel: "正在重试" }));
  try {
    await assistantRequest<{ item?: AssistantItem }>("/v1/assistant/messages", {
      body: { text: prompt.slice(0, 4000), sourceDevice, saveHash },
    });
    mainRetryStateByTarget.set(targetId, { status: "accepted", saveHash });
    return { ok: true };
  } catch (err) {
    const httpStatus =
      (err as { httpStatus?: number; status?: number } | null)?.httpStatus ??
      (err as { status?: number } | null)?.status;
    if (typeof httpStatus === "number" && httpStatus >= 400 && httpStatus < 500) {
      mainRetryStateByTarget.delete(targetId);
    } else {
      mainRetryStateByTarget.set(targetId, { status: "unknown_delivery", saveHash });
    }
    useAssistant.setState((prev) => (prev.busy && prev.busyLabel === "正在重试" ? { busy: false, busyLabel: null } : prev));
    return { ok: false, message: (err as Error).message || "重试失败，请稍后重试" };
  }
}

/** Switches the Main Assistant primary model via `changeConfig` then immediately retries the original prompt. */
export async function switchModelAndRetryMainAssistant(opts: {
  readonly targetItemId: string;
  readonly promptText: string;
  readonly choice: Extract<MobileModelSwitchChoice, { kind: "cloud" }>;
  readonly currentModels: readonly ModelRef[];
}): Promise<{ ok: true } | { ok: false; deduplicated?: true; message: string }> {
  try {
    if (!assistantConfigMod.changeConfig) return { ok: false, message: "切换模型不可用" };
    await assistantConfigMod.changeConfig({
      executionMode: "model",
      models: reorderAssistantModelsForSwitch(opts.currentModels, {
        provider: opts.choice.providerId,
        model: opts.choice.model,
      }),
    });
  } catch (err) {
    return { ok: false, message: (err as Error).message || "切换模型失败" };
  }
  return retryMainAssistantTurn({ targetItemId: opts.targetItemId, promptText: opts.promptText });
}

// ---------------------------------------------------------------------------
// Cross-Calendar-Day Date Separator Projection
// ---------------------------------------------------------------------------

/** Local-timezone `YYYY-MM-DD` calendar day key (returns `""` for invalid/non-positive timestamps). */
export function getLocalCalendarDayKey(tsMs: number | undefined | null): string {
  if (typeof tsMs !== "number" || !Number.isFinite(tsMs) || tsMs <= 0) return "";
  const d = new Date(tsMs);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

/** Formats a restrained calendar date divider label (`今天` / `昨天` / `12月28日` / `2025年12月28日`). */
export function formatMobileDateDividerLabel(tsMs: number, nowMs: number = Date.now()): string {
  const target = new Date(tsMs);
  const now = new Date(nowMs);
  const targetStart = new Date(target.getFullYear(), target.getMonth(), target.getDate()).getTime();
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const dayDiff = Math.round((todayStart - targetStart) / 86_400_000);
  if (dayDiff === 0) return "今天";
  if (dayDiff === 1) return "昨天";
  const m = target.getMonth() + 1;
  const d = target.getDate();
  if (target.getFullYear() === now.getFullYear()) return `${m}月${d}日`;
  return `${target.getFullYear()}年${m}月${d}日`;
}

export interface MobileTimelineDateDivider {
  readonly kind: "date_divider";
  readonly key: string;
  readonly dayKey: string;
  readonly label: string;
  readonly ts: number;
}

export type MobileProjectedEntry<T> = MobileTimelineDateDivider | { readonly kind: "item"; readonly item: T };

/**
 * Projects an ascending (oldest -> newest) message timeline with restrained date dividers at
 * cross-calendar-day boundaries (and above the first message whenever the thread spans multiple days
 * or starts on a day prior to today; single-day today-only threads stay divider-free).
 */
export function projectAscendingWithDateDividers<T>(
  items: readonly T[],
  getTs: (item: T) => number | undefined | null,
  nowMs: number = Date.now(),
): MobileProjectedEntry<T>[] {
  if (items.length === 0) return [];
  const todayKey = getLocalCalendarDayKey(nowMs);
  const distinctDays = new Set<string>();
  for (let i = 0; i < items.length; i += 1) {
    const dk = getLocalCalendarDayKey(getTs(items[i]!));
    if (dk) distinctDays.add(dk);
  }
  const shouldEmitDividers = distinctDays.size > 1 || (distinctDays.size === 1 && !distinctDays.has(todayKey));
  if (!shouldEmitDividers) {
    return items.map((item) => ({ kind: "item", item }));
  }
  const out: MobileProjectedEntry<T>[] = [];
  let prevDayKey = "";
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]!;
    const ts = getTs(item);
    const dayKey = getLocalCalendarDayKey(ts);
    if (dayKey && dayKey !== prevDayKey) {
      out.push({
        kind: "date_divider",
        key: `day-divider:${dayKey}`,
        dayKey,
        label: formatMobileDateDividerLabel(ts as number, nowMs),
        ts: ts as number,
      });
      prevDayKey = dayKey;
    }
    out.push({ kind: "item", item });
  }
  return out;
}

/**
 * Projects an inverted (newest -> oldest) timeline so each date divider sits immediately AFTER
 * the oldest message of its day, rendering visually ABOVE that day's messages in an `inverted` list.
 */
export function projectInvertedWithDateDividers<T>(
  rowsInverted: readonly T[],
  getTs: (row: T) => number | undefined | null,
  nowMs: number = Date.now(),
): MobileProjectedEntry<T>[] {
  if (rowsInverted.length === 0) return [];
  const ascending = [...rowsInverted].reverse();
  const projected = projectAscendingWithDateDividers(ascending, getTs, nowMs);
  return projected.reverse();
}
