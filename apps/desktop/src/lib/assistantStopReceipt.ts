import type { AssistantItem } from "@herdr-pocket/protocol";

export const STOP_RECEIPT_TEXT = "已停止当前回复。";

/** A stopped partial reply is still real content. Keep it and its actions. */
export function userStopFields(text: string) {
  return { stopped: true, stopReason: "user_stopped", text: text.trim() ? text : STOP_RECEIPT_TEXT } as const;
}

export function isStopReceipt(item: AssistantItem): boolean {
  return item.role === "assistant" && item.stopped === true &&
    (item.stopReason === "user_stopped" || item.stopReason === "user_steered") &&
    !item.streaming && (!item.text?.trim() || item.text.trim() === STOP_RECEIPT_TEXT);
}
