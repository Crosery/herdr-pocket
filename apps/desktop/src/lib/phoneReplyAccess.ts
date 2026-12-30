import { threadAccount } from "./phoneInbox";
import type { AssistantPhoneIdentityOption, AssistantPhoneState, AssistantPhoneThread } from "./assistantPhoneTypes";
import type { phoneSyncStore } from "./phoneSyncState";

// REST addresses threads by id alone, even when the screen is filtered to one assistant.
export function uniquePhoneThread(threads: readonly AssistantPhoneThread[], threadId: string): AssistantPhoneThread | undefined {
  if (!threadId) return;
  let match: AssistantPhoneThread | undefined;
  for (const thread of threads) {
    if (thread.id !== threadId) continue;
    if (match) return;
    match = thread;
  }
  return match;
}

// Filter before applying channel/account filters, so hiding one duplicate never
// makes the other one addressable. Preserve the snapshot order and object identity.
export function assistantPhoneRooms(threads: readonly AssistantPhoneThread[], assistantId: string) {
  const seen = new Set<string>();
  const ambiguous = new Set<string>();
  const rooms: AssistantPhoneThread[] = [];
  for (const thread of threads) {
    if (thread.assistantId !== assistantId || !thread.id) continue;
    if (seen.has(thread.id)) ambiguous.add(thread.id);
    else {
      seen.add(thread.id);
      rooms.push(thread);
    }
  }
  return { allThreads: ambiguous.size ? rooms.filter(t => !ambiguous.has(t.id)) : rooms, ambiguous };
}

export function isPhoneTopic(thread: Pick<AssistantPhoneThread, "chatType" | "roomId" | "externalThreadId">): boolean {
  const external = thread.externalThreadId?.trim();
  return thread.chatType === "thread" || Boolean(external && external !== thread.roomId?.trim());
}

/** Resolve the owner from the complete snapshot, not the visible subset. */
export function currentPhoneOwner(phone: AssistantPhoneState, thread: AssistantPhoneThread) {
  if (!phone.serverBacked || phone.previewActive || phone.activeThreadId !== thread.id ||
      phone.activeAssistantId !== thread.assistantId || uniquePhoneThread(phone.threads, thread.id) !== thread) return;
  const owners = phone.assistants.filter(a => a.id === thread.assistantId);
  const owner = owners[0];
  if (owners.length !== 1 || !owner) return;
  const generation = thread.assistantGeneration;
  if (generation != null && generation !== (typeof generation === "number" ? owner.generation : owner.generationUid)) return;
  return owner;
}

// A fallback display match is not authority to post. In particular, a revoked
// binding must never fall back to the same connector's unbound account.
export function hasPhoneReplyTarget(
  phone: AssistantPhoneState,
  thread: AssistantPhoneThread,
  action: "reply" | "handoff",
): boolean {
  const account = threadAccount(thread, phone.accounts);
  if (!account?.enabled || account.liveState !== "connected" || !thread.bindingId?.trim() ||
      thread.bindingId !== (account.bindingId || account.connectorId) ||
      (thread.connectorId && account.connectorId !== thread.connectorId)) return false;
  if (action === "handoff") return true;
  return !isPhoneTopic(thread) || Boolean(thread.topicReplyToMessageId?.trim());
}

export function phoneReplyAccess(
  phone: AssistantPhoneState,
  thread: AssistantPhoneThread | null,
  assistant: AssistantPhoneIdentityOption,
  mode: "demo" | "offline" | "live",
  phase: ReturnType<typeof phoneSyncStore.get>["phase"],
  action: "reply" | "handoff" = "reply",
): "local" | "remote" | "readonly" {
  if (!phone.open || !thread || phone.activeThreadId !== thread.id ||
      phone.activeAssistantId !== assistant.id || thread.assistantId !== assistant.id) return "readonly";
  if (phone.previewActive || (mode === "demo" && !phone.serverBacked)) return "local";
  if (mode !== "live" || phase !== "ready") return "readonly";
  const owner = currentPhoneOwner(phone, thread);
  if (!owner || owner.generationUid !== assistant.generationUid || owner.generation !== assistant.generation)
    return "readonly";
  return hasPhoneReplyTarget(phone, thread, action) ? "remote" : "readonly";
}
