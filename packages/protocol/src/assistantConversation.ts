import type { AssistantItem } from "./assistantMessages.ts";
import { isPhoneConversationItem } from "./socialPhone.ts";

/** Timeline compatibility is deliberately asymmetric. Legacy owner turns can
 * have no origin. An explicitly non-app source is never an owner turn, even
 * if its body, timestamp or sender matches an optimistic owner message. */
export function isAssistantChatItem(item: AssistantItem): boolean {
  if (!item || (item.role !== "user" && item.role !== "assistant") || item.notice) return false;
  if (isPhoneConversationItem(item)) return false;
  return !item.origin || (item.origin.channel === "app" && item.origin.direction !== "outbound_reachout");
}

/** Pure projection. Keep raw state for the phone, activity, and confirmation flows.
 * Reuse immutable snapshot and row references; a streaming delta must not churn the list. */
export function projectAssistantChat<T extends AssistantItem>(items: readonly T[]): T[] {
  const firstBackground = items.findIndex(item => !isAssistantChatItem(item));
  if (firstBackground < 0) return items as T[];
  const visible = items.slice(0, firstBackground);
  for (let i = firstBackground + 1; i < items.length; i++) {
    const item = items[i]!;
    if (isAssistantChatItem(item)) visible.push(item);
  }
  return visible;
}
