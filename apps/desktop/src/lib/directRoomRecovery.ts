import type { BotRoomRetryRequest, BotRoomRetryResponse, BotTurnFailureCode } from "@herdr-pocket/protocol";
import type { BotRoomMessage, BotRoomRecord } from "./botRoomGuards";

export type DirectReceipt = {
  role: "system";
  runStatus: "failed" | "stopped" | "unverified";
  failureReason: string;
  failureCode?: BotTurnFailureCode;
  replyToMessageId?: string;
  runId?: string;
  reason?: string;
};

export type DirectRecovery = DirectReceipt & {
  canRetry: boolean;
  pending: boolean;
  retry: () => void;
  changeModelAndRetry: () => void;
};

/** Only a typed receipt can grant a retry. Never infer ownership from proximity
 * or message text: history pages can arrive out of order or omit the question. */
export function directReceipts(room: BotRoomRecord): Map<string, DirectReceipt> {
  const result = new Map<string, DirectReceipt>();
  if (room.kind !== "direct" || !room.directBotId) return result;
  const questions = new Map<string, number>();
  const latest = new Map<string, number>();
  for (const m of room.messages) {
    if (m.roomId !== room.roomId || (m.botId && m.botId !== room.directBotId)) continue;
    if (m.role === "user") questions.set(m.messageId, m.sequence);
    else if (m.replyToMessageId) latest.set(m.replyToMessageId, Math.max(m.sequence, latest.get(m.replyToMessageId) ?? 0));
  }
  for (const m of room.messages) {
    const { role, runStatus, runId, replyToMessageId } = m;
    if (role !== "system" || m.roomId !== room.roomId || (m.botId && m.botId !== room.directBotId)) continue;
    if (runStatus !== "failed" && runStatus !== "stopped" && runStatus !== "unverified") continue;
    const sequence = replyToMessageId && questions.get(replyToMessageId);
    const reason = !replyToMessageId || !runId ? "缺少原始回复记录，无法重试。"
      : !sequence || sequence >= m.sequence ? "请先加载本话题的原始问题。"
      : latest.get(replyToMessageId) !== m.sequence ? "原问题已有更新的回复。" : undefined;
    result.set(m.messageId, {
      role,
      runStatus,
      runId,
      replyToMessageId,
      failureCode: m.failureCode,
      failureReason: m.failureReason || m.text,
      reason,
    });
  }
  return result;
}

export type RetryTarget = Omit<BotRoomRetryRequest, "requestId"> & {
  roomId: string;
  receiptId: string;
};

export type RetryResult =
  | { status: "accepted" }
  | { status: "unsupported"; question: string; hasImages: boolean }
  | { status: "rejected"; reason: string };

export function retryQuestion(room: BotRoomRecord, target: RetryTarget) {
  if (room.roomId !== target.roomId || room.busy) return;
  const receipt = directReceipts(room).get(target.receiptId);
  if (!receipt || receipt.reason || receipt.replyToMessageId !== target.messageId || receipt.runId !== target.runId) return;
  return room.messages.find(m => m.roomId === room.roomId && m.role === "user" && m.messageId === target.messageId);
}

/** Demo is local only. Reuse the original prompt and append one visibly
 * simulated receipt, never another user message or a fabricated provider call. */
export function demoRetry(
  room: BotRoomRecord,
  botId: string,
  request: BotRoomRetryRequest,
): { response: BotRoomRetryResponse; reply: BotRoomMessage } {
  const sequence = room.messages.reduce((last, m) => Math.max(last, m.sequence), room.sequence ?? 0) + 1;
  const runId = "demo-retry-" + request.requestId;
  const createdAt = Date.now();
  const response: BotRoomRetryResponse = {
    room: {
      ...room,
      leadBotId: room.leadBotId ?? botId,
      stoppedThroughSequence: room.stoppedThroughSequence ?? 0,
      sequence,
      runRevision: (room.runRevision ?? 0) + 1,
      busy: false,
      updatedAt: createdAt,
    },
    runId,
  };
  const reply: BotRoomMessage = {
    id: runId,
    messageId: runId,
    role: "bot",
    senderType: "bot",
    senderId: botId,
    senderName: room.name,
    botId,
    runId,
    roomId: room.roomId,
    requestId: request.requestId,
    replyToMessageId: request.messageId,
    runStatus: "answered",
    text: "演示回复：已针对原问题模拟重试，未调用模型。",
    sequence,
    createdAt,
  };
  return { response, reply };
}
