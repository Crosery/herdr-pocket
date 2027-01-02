/**
 * Cohesive Feishu Group Inbound Policy, Cold-Start Identity Deferral,
 * Bounded Mention Wait-Queue, and External-Bot Safety Helpers.
 *
 * Extracted to keep `feishuScenario.ts` strictly below the 800-line ceiling while
 * enforcing:
 * 1. Binding-level `defaultScenario` / `pureLlmReplyEnabled` effective room policy
 *    resolution when no explicit per-room policy exists yet (preserving strict
 *    `owner_dm` deny-by-default for non-owners when the binding stays in `owner_dm`).
 * 2. Cold-start unknown `botOpenId` deferral: holds structured-mention group frames
 *    in a bounded queue while keeping inbox receipts `pending` until real `botOpenId`
 *    is verified (never guessing by display name, never deadlocking `waitIdle()`).
 * 3. Bounded per-room wait queue when explicit human `@mention` arrives while room
 *    concurrency is temporarily full (re-verifies original anchor, takeover, recall,
 *    mute, and binding version before dispatch).
 * 4. Bounded, loop-safe external-bot explicit `@mention` allowance strictly inside
 *    permitted `multi_bot_war_room` threads (capped to <= 2 steps, never resetting
 *    existing human causal chains, never replying to unmentioned bot posts).
 */
import { createHash } from "node:crypto";
import {
  FEISHU_DEFAULT_ROOM_COOLDOWN_MS,
  FEISHU_DEFAULT_ROOM_HOURLY_MAX,
  buildFeishuConsoleUrl,
  clampFeishuBotChainDepth,
  computeFeishuIdentitySyncStates,
  maskFeishuAppId,
  type FeishuBotIdentityView,
  type FeishuRoomPolicyView,
} from "@herdr-pocket/protocol";
import {
  FeishuBindingStoreError,
  type FeishuBindingRecord,
  type FeishuBindingStore,
  type FeishuRoomPolicyRecord,
} from "./feishuBindingStore.ts";
import type { FeishuBridgeInterceptContext } from "./feishuBridge.ts";
import {
  decodeFeishuEventSender,
  extractStructuredMentions,
  type DecodedFeishuSender,
} from "./feishuGroupContext.ts";
import {
  parseFeishuInboundContent,
  type FeishuScenarioCoordinatorDeps,
  type ParsedFeishuInboundContent,
} from "./feishuScenarioDirect.ts";

const AVATAR_FINGERPRINT_TIMEOUT_MS = 4_000;
const AVATAR_MAX_BYTES = 2 * 1024 * 1024;

/** Hard cap on external-bot-initiated bounded replies per thread/root so third-party bots cannot ping-pong. */
export const FEISHU_EXTERNAL_BOT_MAX_STEPS = 2;

const MAX_DEFERRED_IDENTITY_PER_CONNECTOR = 32;
const DEFERRED_IDENTITY_TTL_MS = 60_000;
const MAX_DEFERRED_MENTIONS_PER_ROOM = 16;

/**
 * Resolves the effective room policy for `(binding, roomId)`:
 * - An explicit persisted `feishu_room_policies` row ALWAYS wins (including `enabled: false` / `muted: true`,
 *   as well as an explicit single-room `enabled: true` opt-in when the binding defaults to `owner_dm`).
 * - When no explicit row exists AND `binding.defaultScenario === "owner_dm"`, ALWAYS returns `null`
 *   (never lets a residual `pureLlmReplyEnabled` flag leak group-peer access after switching back to `owner_dm`).
 * - When no explicit row exists AND the binding is set to a group scenario
 *   (`work_group_oncall` | `multi_bot_war_room` | `quiet_observer`), derives an active explicit-`@mention`-only
 *   effective policy from the binding so UI scenario changes take effect immediately in groups.
 */
export function resolveEffectiveFeishuRoomPolicy(
  store: FeishuBindingStore,
  binding: FeishuBindingRecord,
  roomId: string,
  nowMs: number,
): { policy: FeishuRoomPolicyRecord | null; synthesizedFromBinding: boolean } {
  const explicit = store.getRoomPolicy(binding.bindingId, roomId);
  if (explicit) return { policy: explicit, synthesizedFromBinding: false };
  if (binding.defaultScenario === "owner_dm") {
    return { policy: null, synthesizedFromBinding: false };
  }
  const scenario = binding.defaultScenario;
  const effective: FeishuRoomPolicyRecord = {
    bindingId: binding.bindingId,
    roomId,
    scenario,
    // In rooms without an explicit per-room policy, only answer explicit `@mention`s (never unmentioned chatter).
    pureLlmEnabled: false,
    allowBotToBotInThread: binding.botToBotThreadEnabled && scenario === "multi_bot_war_room",
    allowInternalConsult: true,
    maxBotChainDepth: clampFeishuBotChainDepth(binding.maxBotChainDepth),
    cooldownMs: FEISHU_DEFAULT_ROOM_COOLDOWN_MS,
    hourlyMax: FEISHU_DEFAULT_ROOM_HOURLY_MAX,
    enabled: true,
    muted: false,
    updatedAt: binding.updatedAt || nowMs,
  };
  return { policy: effective, synthesizedFromBinding: true };
}

export interface DeferredIdentityEntry<T> {
  receiptKey: string;
  messageId: string;
  createdAt: number;
  payload: T;
}

/**
 * Bounded per-connector deferral queue for cold-start group messages that carry
 * structured `@mentions` before `botOpenId` has been confirmed by `getBotInfo()`.
 * Never guesses bot identity by name; replays held entries once real `botOpenId` arrives.
 */
export class FeishuDeferredIdentityQueue<T> {
  private readonly queues = new Map<string, DeferredIdentityEntry<T>[]>();
  private readonly probing = new Set<string>();
  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  enqueue(connectorId: string, entry: Omit<DeferredIdentityEntry<T>, "createdAt">): void {
    const now = this.now();
    const list = this.queues.get(connectorId) ?? [];
    this.pruneList(list, now);
    if (list.some((item) => item.receiptKey === entry.receiptKey)) return;
    while (list.length >= MAX_DEFERRED_IDENTITY_PER_CONNECTOR) {
      list.shift();
    }
    list.push({ ...entry, createdAt: now });
    this.queues.set(connectorId, list);
  }

  drain(connectorId: string): DeferredIdentityEntry<T>[] {
    const list = this.queues.get(connectorId);
    if (!list || list.length === 0) return [];
    this.queues.delete(connectorId);
    this.pruneList(list, this.now());
    return list;
  }

  hasPending(connectorId: string): boolean {
    const list = this.queues.get(connectorId);
    if (!list || list.length === 0) return false;
    this.pruneList(list, this.now());
    if (list.length === 0) {
      this.queues.delete(connectorId);
      return false;
    }
    return true;
  }

  /** Starts at most one untracked background `getBotInfo()` probe per connector without blocking `waitIdle()`. */
  startBackgroundProbe(
    connectorId: string,
    probe: () => Promise<{ openId?: string; appName?: string } | null>,
    onResolved: (info: { openId: string; appName?: string }) => void,
  ): void {
    if (this.probing.has(connectorId)) return;
    this.probing.add(connectorId);
    void Promise.resolve()
      .then(() => probe())
      .then((info) => {
        const openId = info?.openId?.trim() || "";
        if (openId) onResolved({ openId, ...(info?.appName ? { appName: info.appName } : {}) });
      })
      .catch(() => {
        // Non-fatal: next runtime connect or incoming event can retry identity resolution.
      })
      .finally(() => {
        this.probing.delete(connectorId);
      });
  }

  clear(): void {
    this.queues.clear();
    this.probing.clear();
  }

  private pruneList(list: DeferredIdentityEntry<T>[], now: number): void {
    while (list.length > 0 && now - list[0]!.createdAt > DEFERRED_IDENTITY_TTL_MS) {
      list.shift();
    }
  }
}

export interface QueuedRoomMentionTask {
  senderKey: string;
  messageId: string;
  run: () => Promise<void>;
}

interface InternalQueuedMentionTask extends QueuedRoomMentionTask {
  resolve: () => void;
}

/**
 * Bounded per-room wait queue for explicit human `@mention`s that hit temporary room
 * concurrency limits (`FEISHU_ROOM_MAX_CONCURRENT_TURNS`). Coalesces rapid follow-ups
 * from the same sender/thread key onto the latest anchor and drains FIFO as slots free.
 */
export class FeishuBoundedMentionWaitQueue {
  private readonly queues = new Map<string, InternalQueuedMentionTask[]>();

  enqueue(roomId: string, task: QueuedRoomMentionTask): { queued: boolean; done: Promise<void> } {
    const list = this.queues.get(roomId) ?? [];
    const existingIdx = list.findIndex((item) => item.messageId === task.messageId);
    if (existingIdx >= 0) return { queued: true, done: Promise.resolve() };
    let resolve!: () => void;
    const done = new Promise<void>((r) => { resolve = r; });
    const entry: InternalQueuedMentionTask = { ...task, resolve };
    if (list.length >= MAX_DEFERRED_MENTIONS_PER_ROOM) return { queued: false, done: Promise.resolve() };
    list.push(entry);
    this.queues.set(roomId, list);
    return { queued: true, done };
  }

  shift(roomId: string): QueuedRoomMentionTask | undefined {
    const list = this.queues.get(roomId);
    if (!list || list.length === 0) return undefined;
    const next = list.shift()!;
    if (list.length === 0) this.queues.delete(roomId);
    return {
      senderKey: next.senderKey,
      messageId: next.messageId,
      run: () => next.run().finally(() => next.resolve()),
    };
  }

  clear(): void {
    for (const list of this.queues.values()) {
      for (const item of list) item.resolve();
    }
    this.queues.clear();
  }
}

export const FEISHU_PENDING_RESUME_BATCH_SIZE = 64;

export interface FeishuPendingResumeRow {
  receiptKey: string;
  bindingId: string;
  roomId: string;
  messageId: string;
  pendingPayloadJson: string;
  receivedAt: number;
}

/**
 * Keyset-cursor paginated batch driver for persisted `status='pending'` inbox receipts:
 * - Advances strictly by `(received_at, receipt_key)` so unready/cold-start head entries
 *   never block subsequent pages or ready bindings.
 * - Bounds concurrency to one batch (`batchSize = 64`) at a time and halts immediately
 *   when a short page is reached (zero spinning).
 */
export async function drainPendingFeishuInboxBatches(input: {
  isClosed: () => boolean;
  fetchPage: (after?: { receivedAt: number; receiptKey: string }) => FeishuPendingResumeRow[];
  dispatchRow: (row: FeishuPendingResumeRow) => Promise<void> | null;
  onComplete?: () => void;
  batchSize?: number;
}): Promise<number> {
  const batchSize = input.batchSize ?? FEISHU_PENDING_RESUME_BATCH_SIZE;
  let cursor: { receivedAt: number; receiptKey: string } | undefined;
  let resumed = 0;
  while (!input.isClosed()) {
    const page = input.fetchPage(cursor);
    if (page.length === 0) break;
    const tasks: Promise<void>[] = [];
    for (const row of page) {
      if (input.isClosed()) return resumed;
      const task = input.dispatchRow(row);
      if (task) {
        tasks.push(task);
        resumed += 1;
      }
    }
    if (tasks.length > 0) await Promise.allSettled(tasks);
    if (page.length < batchSize) break;
    const last = page[page.length - 1]!;
    if (cursor && last.receivedAt === cursor.receivedAt && last.receiptKey === cursor.receiptKey) break;
    cursor = { receivedAt: last.receivedAt, receiptKey: last.receiptKey };
  }
  if (!input.isClosed()) input.onComplete?.();
  return resumed;
}

export interface PreparedPendingFeishuInbound {
  receiptKey: string;
  binding: FeishuBindingRecord;
  ctx: FeishuBridgeInterceptContext;
  sender: DecodedFeishuSender;
  messageId: string;
  chatId: string;
  threadId?: string;
  rootId?: string;
  parentId?: string;
  chatType: string;
  parsed: ParsedFeishuInboundContent;
  mentions: ReturnType<typeof extractStructuredMentions>;
  receivedAt: number;
}

/**
 * Validates, barrier-reconciles, claims, and decodes a single persisted `pending`
 * inbox receipt for replay. Returns `null` without claiming when the row is already
 * in-flight, waiting for an inactive binding/bridge, or waiting for cold-start `botOpenId`.
 */
export function preparePendingFeishuInboxRow(input: {
  row: FeishuPendingResumeRow;
  store: FeishuBindingStore;
  deps: FeishuScenarioCoordinatorDeps;
  now: () => number;
}): PreparedPendingFeishuInbound | null {
  const { row, store, deps, now } = input;
  if (store.isInboxReceiptInFlight(row.receiptKey)) return null;
  const env = parsePendingInboundEnvelope(row.pendingPayloadJson);
  const binding = store.getBinding(row.bindingId);
  if (!env || !binding || binding.status === "revoked") {
    store.markInboxReceiptProcessed(row.receiptKey);
    return null;
  }
  if (binding.status !== "active") return null;
  const msg = (env.payload.message && typeof env.payload.message === "object" ? env.payload.message : {}) as Record<string, unknown>;
  const threadId = typeof msg.thread_id === "string" && msg.thread_id.trim() ? msg.thread_id.trim() : undefined;
  const barrier = store.findInboxReplayBarrier({
    receiptKey: row.receiptKey, bindingId: row.bindingId, roomId: row.roomId, messageId: row.messageId,
  });
  if (barrier) {
    reconcileInterruptedFeishuReceipt({
      store, binding, receiptKey: row.receiptKey, roomId: row.roomId, messageId: row.messageId,
      ...(threadId ? { threadId } : {}), barrier, recordSocialFailure: deps.recordSocialFailure,
    });
    return null;
  }
  const api = deps.feishuBridge?.getApiClient?.(binding.connectorId);
  if (!api) return null;
  const sec = deps.getConnectorSecret(binding.connectorId);
  const effectiveBotOpenId = (env.botOpenId || binding.botOpenId || sec?.botOpenId || "").trim();
  const chatType = typeof msg.chat_type === "string" ? msg.chat_type : "p2p";
  const rawMentions = Array.isArray(msg.mentions)
    ? (msg.mentions as Array<{ key?: string; name?: string; id?: { open_id?: string }; open_id?: string }>)
    : undefined;
  const parsed = parseFeishuInboundContent(
    typeof msg.message_type === "string" ? msg.message_type : "text",
    typeof msg.content === "string" ? msg.content : "",
    effectiveBotOpenId,
    rawMentions,
  );
  if ((!effectiveBotOpenId && chatType !== "p2p" && parsed.mentionedOpenIds.length > 0) || !store.claimPendingInboxReceipt(row.receiptKey)) {
    return null;
  }
  if (parsed.mentionedBot) store.updateInboxReceiptMentioned(row.receiptKey, true);
  const ctx: FeishuBridgeInterceptContext = {
    connectorId: binding.connectorId, region: binding.region, appId: binding.appId,
    botOpenId: effectiveBotOpenId, botName: env.botName || binding.feishuName || "",
    ownerOpenId: env.ownerOpenId ?? sec?.ownerOpenId, allowedOpenIds: env.allowedOpenIds ?? sec?.allowedOpenIds,
    eventType: env.eventType, payload: env.payload, api,
    markInbound: () => {}, markOutbound: () => { deps.feishuBridge?.markRuntimeOutbound?.(binding.connectorId); },
  };
  const rootId = typeof msg.root_id === "string" && msg.root_id.trim() ? msg.root_id.trim() : undefined;
  const parentId = typeof msg.parent_id === "string" && msg.parent_id.trim() ? msg.parent_id.trim() : undefined;
  return {
    receiptKey: row.receiptKey, binding, ctx, sender: decodeFeishuEventSender(env.payload.sender),
    messageId: row.messageId, chatId: row.roomId, threadId, rootId, parentId, chatType, parsed,
    mentions: extractStructuredMentions(msg.mentions), receivedAt: env.receivedAt || row.receivedAt || now(),
  };
}

export function reconcileInterruptedFeishuReceipt(input: {
  store: FeishuBindingStore;
  binding: FeishuBindingRecord;
  receiptKey: string;
  roomId: string;
  messageId: string;
  threadId?: string;
  barrier: string;
  recordSocialFailure?: FeishuScenarioCoordinatorDeps["recordSocialFailure"];
}): void {
  const { store, binding, receiptKey, roomId, messageId, threadId, barrier, recordSocialFailure } = input;
  store.finalizeDanglingReservedSlots(binding.bindingId, roomId, messageId);
  store.completeArbitrationClaim(`${binding.authDomain}/${roomId}/${messageId}`);
  const uncertain =
    barrier === "publish_slot_reserved" ||
    barrier === "publish_slot_unknown" ||
    barrier === "send_started" ||
    barrier === "delivery_unknown" ||
    barrier === "tool_side_effect";
  if (uncertain) {
    const assistantId = binding.targetKind === "project" && binding.botId ? binding.botId : "main";
    recordSocialFailure?.({
      assistantId,
      bindingId: binding.bindingId,
      roomId,
      ...(threadId ? { externalThreadId: threadId } : {}),
      replyToMessageId: messageId,
      phase: "unverified",
      error: barrier,
    });
  }
  store.markInboxReceiptProcessed(receiptKey);
}

/** Reconciles any dangling `'reserved'` publish slots after restart into `'unknown'` + Social Phone `unverified`. */
export function reconcileDanglingFeishuPublishSlots(
  store: FeishuBindingStore,
  recordSocialFailure?: FeishuScenarioCoordinatorDeps["recordSocialFailure"],
): number {
  const slots = store.listDanglingReservedSlots();
  let reconciled = 0;
  for (const s of slots) {
    store.finalizePublishSlot(s.slotKey, "unknown");
    const binding = store.getBinding(s.bindingId);
    if (binding) {
      store.completeArbitrationClaim(`${binding.authDomain}/${s.roomId}/${s.targetMessageId}`);
      const assistantId = binding.targetKind === "project" && binding.botId ? binding.botId : "main";
      recordSocialFailure?.({
        assistantId,
        bindingId: binding.bindingId,
        roomId: s.roomId,
        ...(s.threadId ? { externalThreadId: s.threadId } : {}),
        replyToMessageId: s.targetMessageId,
        phase: "unverified",
        error: "publish_slot_interrupted",
      });
    }
    reconciled += 1;
  }
  return reconciled;
}

export function buildFeishuBindingViewHelper(
  deps: Pick<FeishuScenarioCoordinatorDeps, "getMainAssistantInfo" | "getProjectBot">,
  binding: FeishuBindingRecord,
): FeishuBotIdentityView {
  const main = deps.getMainAssistantInfo();
  const project = binding.targetKind === "project" && binding.botId ? deps.getProjectBot(binding.botId) : null;
  const assistantName = binding.targetKind === "project" ? (project?.name ?? binding.botId ?? "项目助理") : main.name;
  const assistantAvatarId = binding.targetKind === "project" ? project?.avatarId : main.avatarId;
  const syncStates = computeFeishuIdentitySyncStates({
    assistantName,
    feishuName: binding.feishuName,
    assistantAvatarId,
    baselineAssistantAvatarId: binding.baselineAssistantAvatarId,
    feishuAvatarUrl: binding.feishuAvatarUrl,
    feishuAvatarFingerprint: binding.feishuAvatarFingerprint,
    baselineFeishuAvatarFingerprint: binding.baselineFeishuAvatarFingerprint,
    groupMsgCapability: binding.groupMsgCapability,
    defaultScenario: binding.defaultScenario,
    allowPeerDm: binding.allowPeerDm,
    pureLlmReplyEnabled: binding.pureLlmReplyEnabled,
    botToBotThreadEnabled: binding.botToBotThreadEnabled,
    lastProbedAt: binding.lastProbedAt,
  });
  return {
    connectorId: binding.connectorId,
    bindingId: binding.bindingId,
    bindingVersion: binding.bindingVersion,
    targetKind: binding.targetKind,
    ...(binding.botId ? { botId: binding.botId } : {}),
    botGeneration: binding.botGeneration,
    region: binding.region,
    ...(maskFeishuAppId(binding.appId) ? { appIdHint: maskFeishuAppId(binding.appId) } : {}),
    ...(binding.botOpenId ? { botOpenId: binding.botOpenId } : {}),
    ...(binding.feishuName ? { feishuName: binding.feishuName } : {}),
    ...(binding.feishuAvatarUrl ? { feishuAvatarUrl: binding.feishuAvatarUrl } : {}),
    assistantName,
    ...(assistantAvatarId ? { assistantAvatarId } : {}),
    syncStates,
    ...(buildFeishuConsoleUrl(binding.region, binding.appId) ? { consoleUrl: buildFeishuConsoleUrl(binding.region, binding.appId) } : {}),
    groupMsgCapability: binding.groupMsgCapability,
    defaultScenario: binding.defaultScenario,
    allowPeerDm: binding.allowPeerDm,
    pureLlmReplyEnabled: binding.pureLlmReplyEnabled,
    botToBotThreadEnabled: binding.botToBotThreadEnabled,
    maxBotChainDepth: binding.maxBotChainDepth,
    ...(binding.lastProbedAt !== undefined ? { lastProbedAt: binding.lastProbedAt } : {}),
    status: binding.status,
  };
}

export function toFeishuRoomPolicyViewHelper(p: FeishuRoomPolicyRecord): FeishuRoomPolicyView {
  return {
    bindingId: p.bindingId,
    roomId: p.roomId,
    ...(p.roomName ? { roomName: p.roomName } : {}),
    scenario: p.scenario,
    pureLlmEnabled: p.pureLlmEnabled,
    allowBotToBotInThread: p.allowBotToBotInThread,
    allowInternalConsult: p.allowInternalConsult,
    maxBotChainDepth: p.maxBotChainDepth,
    cooldownMs: p.cooldownMs,
    hourlyMax: p.hourlyMax,
    ...(p.quietStartHour !== undefined ? { quietStartHour: p.quietStartHour } : {}),
    ...(p.quietEndHour !== undefined ? { quietEndHour: p.quietEndHour } : {}),
    enabled: p.enabled,
    updatedAt: p.updatedAt,
  };
}

export async function computeFeishuAvatarFingerprint(fetchImpl: typeof fetch, avatarUrl: string): Promise<string | undefined> {
  try {
    const parsed = new URL(avatarUrl);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return undefined;
    const res = await fetchImpl(avatarUrl, { method: "GET", signal: AbortSignal.timeout(AVATAR_FINGERPRINT_TIMEOUT_MS) });
    if (!res.ok) return undefined;
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.byteLength === 0 || buf.byteLength > AVATAR_MAX_BYTES) return undefined;
    return createHash("sha256").update(buf).digest("hex").slice(0, 32);
  } catch {
    return undefined;
  }
}

export interface PersistedPendingInboundEnvelope {
  connectorId: string;
  region: "feishu" | "lark";
  appId: string;
  botOpenId?: string;
  botName?: string;
  ownerOpenId?: string;
  allowedOpenIds?: string[];
  eventType: string;
  payload: Record<string, unknown>;
  receivedAt: number;
}

export function serializePendingInboundEnvelope(input: PersistedPendingInboundEnvelope): string | undefined {
  try {
    const raw = JSON.stringify(input);
    return raw.length <= 32 * 1024 ? raw : undefined;
  } catch {
    return undefined;
  }
}

export function parsePendingInboundEnvelope(raw: string): PersistedPendingInboundEnvelope | null {
  try {
    const obj = JSON.parse(raw) as Partial<PersistedPendingInboundEnvelope>;
    if (!obj || typeof obj.connectorId !== "string" || typeof obj.appId !== "string" || typeof obj.eventType !== "string" || !obj.payload || typeof obj.payload !== "object") {
      return null;
    }
    return {
      connectorId: obj.connectorId,
      region: obj.region === "lark" ? "lark" : "feishu",
      appId: obj.appId,
      ...(typeof obj.botOpenId === "string" ? { botOpenId: obj.botOpenId } : {}),
      ...(typeof obj.botName === "string" ? { botName: obj.botName } : {}),
      ...(typeof obj.ownerOpenId === "string" ? { ownerOpenId: obj.ownerOpenId } : {}),
      ...(Array.isArray(obj.allowedOpenIds) ? { allowedOpenIds: obj.allowedOpenIds.filter((x): x is string => typeof x === "string") } : {}),
      eventType: obj.eventType,
      payload: obj.payload as Record<string, unknown>,
      receivedAt: typeof obj.receivedAt === "number" ? obj.receivedAt : Date.now(),
    };
  } catch {
    return null;
  }
}

export function backfillLegacyFeishuConnectors(
  store: FeishuBindingStore,
  deps: Pick<FeishuScenarioCoordinatorDeps, "listConfiguredFeishuConnectors" | "getConnectorSecret">,
  buildAuthDomain: (region: "feishu" | "lark") => string,
  defaultChainDepth: number,
): number {
  const configured = deps.listConfiguredFeishuConnectors?.() ?? [];
  let created = 0;
  for (const c of configured) {
    if (!c.enabled || store.hasConnectorHistoryOrRevocation(c.id)) continue;
    const secret = deps.getConnectorSecret(c.id);
    if (!secret?.appId) continue;
    const region = secret.region === "lark" || c.region === "lark" ? "lark" : "feishu";
    if (store.getActiveBindingByApp(region, secret.appId)) continue;
    try {
      store.createBinding({
        authDomain: buildAuthDomain(region), targetKind: "main", botGenerationUid: "main",
        connectorId: c.id, region, appId: secret.appId,
        ...(secret.botOpenId ? { botOpenId: secret.botOpenId } : {}),
        ...(secret.botName || c.botName || c.label ? { feishuName: secret.botName || c.botName || c.label } : {}),
        groupMsgCapability: "unknown", defaultScenario: "owner_dm", pureLlmReplyEnabled: false,
        botToBotThreadEnabled: false, maxBotChainDepth: defaultChainDepth, status: "active",
      });
      created += 1;
    } catch {
      // Ignore uniqueness conflict when another assistant already owns this appId.
    }
  }
  return created;
}

export function reconcileStaleFeishuProjectBindings(
  store: FeishuBindingStore,
  deps: Pick<FeishuScenarioCoordinatorDeps, "getProjectBot" | "getProjectBotGenerationUid" | "socialProvisioner" | "feishuBridge">,
): number {
  let revoked = 0;
  for (const binding of store.listBindings()) {
    if (binding.targetKind !== "project") continue;
    const liveBot = binding.botId ? deps.getProjectBot(binding.botId) : null;
    const liveGenUid = binding.botId ? deps.getProjectBotGenerationUid(binding.botId) : null;
    const stale = !binding.botId || !liveBot || !liveGenUid || (Boolean(binding.botGenerationUid) && binding.botGenerationUid !== liveGenUid);
    if (!stale) continue;
    store.revokeBinding(binding.bindingId);
    deps.socialProvisioner.cancelByTarget("project", binding.botId);
    deps.feishuBridge.disconnectConnector(binding.connectorId);
    revoked += 1;
  }
  return revoked;
}

export async function syncFeishuBindingHelper(input: {
  store: FeishuBindingStore;
  deps: FeishuScenarioCoordinatorDeps;
  fetchImpl: typeof fetch;
  now: () => number;
  bindingId: string;
  direction: "probe" | "pull_to_assistant";
  actor: string;
}): Promise<{ binding: FeishuBotIdentityView; updatedAssistant?: { name?: string } }> {
  const { store, deps, fetchImpl, now, bindingId, direction, actor } = input;
  const existing = store.getBinding(bindingId);
  if (!existing || existing.status === "revoked") {
    throw new FeishuBindingStoreError(404, "not_found", `飞书绑定「${bindingId}」不存在或已撤销`);
  }
  const api = deps.feishuBridge.getApiClient(existing.connectorId);
  if (!api) throw new FeishuBindingStoreError(409, "conflict", "缺少该飞书绑定的有效凭证，无法探测资料");
  const info = await api.getBotInfo();
  const liveRemoteName = info.appName?.trim() || "";
  const avatarUrl = info.avatarUrl ?? existing.feishuAvatarUrl;
  const avatarFp = avatarUrl ? await computeFeishuAvatarFingerprint(fetchImpl, avatarUrl) : undefined;
  const currentAvatarId = existing.targetKind === "project" && existing.botId
    ? deps.getProjectBot(existing.botId)?.avatarId : deps.getMainAssistantInfo().avatarId;
  const baselineAvatarPatch = avatarFp && !existing.baselineFeishuAvatarFingerprint
    ? { baselineFeishuAvatarFingerprint: avatarFp, ...(currentAvatarId ? { baselineAssistantAvatarId: currentAvatarId } : {}) } : {};
  const updated = store.updateBinding(bindingId, {
    ...(info.openId ? { botOpenId: info.openId } : {}), feishuName: liveRemoteName,
    ...(avatarUrl ? { feishuAvatarUrl: avatarUrl } : {}), feishuAvatarFingerprint: avatarFp ?? "",
    ...baselineAvatarPatch, lastProbedAt: now(), bumpVersion: false,
  });
  const sec = deps.getConnectorSecret(existing.connectorId);
  if (sec && (info.openId || liveRemoteName)) {
    deps.saveConnectorSecret(
      existing.connectorId,
      { ...sec, ...(info.openId ? { botOpenId: info.openId } : {}), ...(liveRemoteName ? { botName: liveRemoteName } : {}) },
      "feishu-sync",
    );
  }
  let updatedAssistant: { name?: string } | undefined;
  if (direction === "pull_to_assistant" && liveRemoteName) {
    if (updated.targetKind === "main") deps.updateMainAssistantName(liveRemoteName, actor);
    else if (updated.botId) deps.updateProjectBotName(updated.botId, liveRemoteName);
    updatedAssistant = { name: liveRemoteName };
  }
  return { binding: buildFeishuBindingViewHelper(deps, updated), ...(updatedAssistant ? { updatedAssistant } : {}) };
}
