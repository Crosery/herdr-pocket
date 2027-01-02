/**
 * Reactive store and mutator actions for 「助理的手机」.
 * Pure types, layout solver, account derivation, and wake guardrails live in `./assistantPhoneTypes`.
 */
import { SOCIAL_PHONE_ACTIVITY_WINDOW } from "@herdr-pocket/protocol";
import { threadAccount } from "./phoneInbox";
import { createStore } from "./store";
import { uniquePhoneThread } from "./phoneReplyAccess";
import {
  ASSISTANT_PHONE_TRACE_LIMIT_PER_ASSISTANT,
  shouldAutoExpandPhoneForActivity,
  type AssistantPhoneAccount,
  type AssistantPhoneChannel,
  type AssistantPhoneIdentityOption,
  type AssistantPhoneLiveActivity,
  type AssistantPhoneMessage,
  type AssistantPhonePreviewSeed,
  type AssistantPhoneState,
  type AssistantPhoneThread,
  type AssistantPhoneWakeGuards,
} from "./assistantPhoneTypes";

export * from "./assistantPhoneTypes";

const INITIAL_STATE: AssistantPhoneState = {
  open: false,
  presenceMode: "collapsed",
  activeAssistantId: "main",
  activeChannel: "all",
  activeAccountId: null,
  activeThreadId: null,
  accountRosterOpen: false,
  accountSearchQuery: "",
  threads: [],
  assistants: [],
  accounts: [],
  draftsByKey: {},
  scrollByKey: {},
  editingApprovalId: null,
  approvalEditText: "",
  promotePreview: null,
  lightboxImage: null,
  settledApprovalIds: {},
  liveActivity: null,
  seenOpSeqByOpId: {},
  recentTracesByAssistant: {},
  dismissedTurnIds: {},
  hoverPaused: false,
  lastCloseWasManual: false,
  nudgeTick: 0,
  serverBacked: false,
  previewActive: false,
  previewOnlineCount: null,
};

export const assistantPhoneStore = createStore<AssistantPhoneState>(INITIAL_STATE);

export function setAssistantPhoneOpen(open: boolean, reason: "manual" | "auto" = "manual"): void {
  assistantPhoneStore.set((s) => {
    if (open) {
      return {
        ...s,
        open: true,
        presenceMode: reason === "manual" ? "pinned" : "auto_preview",
        lastCloseWasManual: false,
      };
    }
    const dismissed = { ...s.dismissedTurnIds };
    if (reason === "manual") {
      for (const activity of [...Object.values(s.runningOps ?? {}), s.liveActivity]) {
        if (activity?.assistantId === s.activeAssistantId) dismissed[activity.turnId ?? activity.opId] = true;
      }
    }
    return {
      ...s,
      open: false,
      presenceMode: "collapsed",
      promotePreview: null,
      editingApprovalId: null,
      accountRosterOpen: false,
      lightboxImage: null,
      hoverPaused: false,
      lastCloseWasManual: reason === "manual",
      dismissedTurnIds: recent(dismissed),
    };
  });
}

export function toggleAssistantPhoneOpen(): void {
  setAssistantPhoneOpen(!assistantPhoneStore.get().open, "manual");
}

export function pinAssistantPhone(): void {
  assistantPhoneStore.set((s) => (s.open && s.presenceMode !== "pinned" ? { ...s, presenceMode: "pinned" } : s));
}

export function setAssistantPhoneHoverPaused(paused: boolean): void {
  assistantPhoneStore.set((s) => (s.hoverPaused === paused ? s : { ...s, hoverPaused: paused }));
}

function recent<T>(items: Record<string, T>): Record<string, T> {
  const keys = Object.keys(items);
  for (const key of keys.slice(0, Math.max(0, keys.length - SOCIAL_PHONE_ACTIVITY_WINDOW))) delete items[key];
  return items;
}

export function isPhoneReceipt(event: AssistantPhoneLiveActivity | null): boolean {
  return (
    !!event && (event.settled === true || ["awaiting_approval", "sent", "failed", "unverified"].includes(event.stage))
  );
}

function recordAssistantPhoneTerminalTrace(
  prev: Readonly<Record<string, AssistantPhoneLiveActivity[]>> | undefined,
  event: AssistantPhoneLiveActivity,
): Record<string, AssistantPhoneLiveActivity[]> {
  const map: Record<string, AssistantPhoneLiveActivity[]> = { ...(prev ?? {}) };
  const list = map[event.assistantId] ?? [];
  const filtered = list.filter((item) => item.opId !== event.opId);
  const next = [{ ...event }, ...filtered]
    .sort((a, b) => (b.updatedAt - a.updatedAt) || (b.seq - a.seq))
    .slice(0, ASSISTANT_PHONE_TRACE_LIMIT_PER_ASSISTANT);
  map[event.assistantId] = next;
  return map;
}

/**
 * Returns the complete isolated activity trace list for `assistantId`: active in-flight ops
 * followed by retained terminal traces (`sent` / `failed` / `unverified` / `awaiting_approval` / `settled`),
 * deduplicated by `opId` so switching assistants or letting the 3s receipt banner expire never loses traces.
 */
export function getAssistantPhoneTraces(
  state: Pick<AssistantPhoneState, "runningOps" | "recentTracesByAssistant">,
  assistantId: string,
): AssistantPhoneLiveActivity[] {
  const out: AssistantPhoneLiveActivity[] = [];
  const seen = new Set<string>();
  const running = Object.values(state.runningOps ?? {})
    .filter((op) => op.assistantId === assistantId)
    .sort((a, b) => (b.updatedAt - a.updatedAt) || (b.seq - a.seq));
  for (const op of running) {
    if (seen.has(op.opId)) continue;
    seen.add(op.opId);
    out.push(op);
  }
  for (const trace of state.recentTracesByAssistant?.[assistantId] ?? []) {
    if (seen.has(trace.opId)) continue;
    seen.add(trace.opId);
    out.push(trace);
  }
  return out;
}

export function completeAssistantPhoneReceiptHold(opts?: { phoneInputActive?: boolean }): void {
  assistantPhoneStore.set((s) => {
    if (s.hoverPaused || opts?.phoneInputActive) return s;
    if (s.presenceMode !== "receipt_hold") return isPhoneReceipt(s.liveActivity) ? { ...s, liveActivity: null } : s;
    return {
      ...s,
      open: false,
      presenceMode: "collapsed",
      lastCloseWasManual: false,
      liveActivity: null,
      activeThreadId: null,
    };
  });
}

/**
 * Applies a real social tool event deduplicated by `(opId, seq)`.
 * Out-of-order / duplicate sequences are strictly ignored.
 */
export function applySocialPhoneLiveEvent(
  event: AssistantPhoneLiveActivity,
  guards: AssistantPhoneWakeGuards,
): boolean {
  let applied = false;
  assistantPhoneStore.set((s) => {
    if (event.isReplay || !event.opId || !Number.isSafeInteger(event.seq) || event.seq < 0) return s;
    const prevSeq = Object.hasOwn(s.seenOpSeqByOpId, event.opId) ? s.seenOpSeqByOpId[event.opId]! : -1;
    if (event.seq <= prevSeq) return s;
    applied = true;
    const seenOpSeqByOpId = recent({ ...s.seenOpSeqByOpId, [event.opId]: event.seq });
    const isTerminal = isPhoneReceipt(event);
    const runningOps = { ...s.runningOps };
    if (isTerminal) delete runningOps[event.opId];
    else runningOps[event.opId] = event;
    for (const id of Object.keys(runningOps)) if (!Object.hasOwn(seenOpSeqByOpId, id)) delete runningOps[id];
    const recentTracesByAssistant = isTerminal
      ? recordAssistantPhoneTerminalTrace(s.recentTracesByAssistant, event)
      : s.recentTracesByAssistant ?? {};
    const others = Object.values(runningOps).filter(
      (op) => op.assistantId === s.activeAssistantId && op.opId !== event.opId,
    );
    const stillRunning = others.at(-1);
    const base = { ...s, runningOps, recentTracesByAssistant, seenOpSeqByOpId, nudgeTick: s.nudgeTick + 1 };
    if (event.assistantId !== s.activeAssistantId) return base;
    if (isTerminal && stillRunning)
      return { ...base, liveActivity: { ...stillRunning, extraActiveCount: others.length - 1 } };
    const canAutoExpand = !event.settled && shouldAutoExpandPhoneForActivity(s, event, guards);
    const shouldFocusThread =
      canAutoExpand &&
      s.presenceMode !== "pinned" &&
      Boolean(event.threadId) &&
      event.assistantId === s.activeAssistantId;

    let nextOpen = s.open;
    let nextPresence = s.presenceMode;
    if (canAutoExpand) {
      nextOpen = true;
      nextPresence = isTerminal ? "receipt_hold" : "auto_preview";
    } else if (s.presenceMode === "auto_preview" && isTerminal) {
      nextPresence = "receipt_hold";
    }

    return {
      ...base,
      open: nextOpen,
      presenceMode: nextPresence,
      activeThreadId: shouldFocusThread ? event.threadId! : s.activeThreadId,
      liveActivity: { ...event, extraActiveCount: others.length },
    };
  });
  return applied;
}

export function selectAssistantPhoneIdentity(assistantId: string): void {
  assistantPhoneStore.set((s) => ({
    ...s,
    activeAssistantId: assistantId,
    lightboxImage: null,
    liveActivity: Object.values(s.runningOps ?? {}).find((op) => op.assistantId === assistantId) ?? null,
    activeChannel: "all",
    activeAccountId: null,
    activeThreadId: null,
    accountRosterOpen: false,
    accountSearchQuery: "",
    promotePreview: null,
    editingApprovalId: null,
  }));
}

export function selectAssistantPhoneChannel(channel: "all" | AssistantPhoneChannel): void {
  assistantPhoneStore.set((s) => ({ ...s, activeChannel: channel, activeAccountId: null }));
}

export function selectAssistantPhoneAccount(accountId: string | null): void {
  assistantPhoneStore.set((s) => ({
    ...s,
    activeAccountId: accountId,
    activeChannel: accountId ? "all" : s.activeChannel,
    accountRosterOpen: false,
  }));
}

export function setAssistantPhoneAccountRosterOpen(open: boolean): void {
  assistantPhoneStore.set((s) => ({ ...s, accountRosterOpen: open, ...(open ? {} : { accountSearchQuery: "" }) }));
}

export function setAssistantPhoneAccountSearch(query: string): void {
  assistantPhoneStore.set((s) => ({ ...s, accountSearchQuery: query }));
}

export function setAssistantPhoneLightboxImage(img: { src: string; alt: string } | null): void {
  assistantPhoneStore.set((s) => ({ ...s, lightboxImage: img }));
}

export function currentPhoneThread(state: AssistantPhoneState, id: string | null) {
  if (!id) return;
  return uniquePhoneThread(state.threads.filter(t => t.assistantId === state.activeAssistantId), id);
}

export function samePhoneThread(a: AssistantPhoneThread, b: AssistantPhoneThread): boolean {
  return a.id === b.id && a.assistantId === b.assistantId && a.channel === b.channel &&
    a.chatType === b.chatType && a.roomId === b.roomId && a.externalThreadId === b.externalThreadId &&
    a.bindingId === b.bindingId && a.connectorId === b.connectorId &&
    a.bindingVersion === b.bindingVersion && a.assistantGeneration === b.assistantGeneration;
}

export function openAssistantPhoneThread(threadId: string | null): void {
  const current = currentPhoneThread(assistantPhoneStore.get(), threadId);
  assistantPhoneStore.set((s) => ({
    ...s,
    activeThreadId: threadId,
    accountRosterOpen: false,
    promotePreview: null,
    editingApprovalId: null,
    // A live receipt, not opening the route, owns the server-backed badge.
    threads: current && (!s.serverBacked || s.previewActive)
      ? s.threads.map((t) => (t === current ? { ...t, unreadCount: 0 } : t)) : s.threads,
  }));
}

export function updateAssistantPhoneDraft(isolationKey: string, text: string): void {
  assistantPhoneStore.set((s) => ({
    ...s,
    draftsByKey: { ...s.draftsByKey, [isolationKey]: text },
  }));
}

export function saveAssistantPhoneScroll(isolationKey: string, scrollTop: number): void {
  assistantPhoneStore.set((s) => ({
    ...s,
    scrollByKey: { ...s.scrollByKey, [isolationKey]: scrollTop },
  }));
}

export function toggleAssistantPhoneTakeover(threadId: string, nextTakenOverOverride?: boolean): void {
  const current = currentPhoneThread(assistantPhoneStore.get(), threadId);
  if (!current) return;
  assistantPhoneStore.set((s) => ({
    ...s,
    threads: s.threads.map((t) => {
      if (t !== current) return t;
      const nextTakenOver = nextTakenOverOverride ?? !t.takenOver;
      return {
        ...t,
        takenOver: nextTakenOver,
        status: nextTakenOver
          ? "taken_over"
          : t.pendingApproval && !t.pendingApproval.resolved
          ? "pending_approval"
          : "replied",
      };
    }),
  }));
}

export function sendOwnerTakeoverMessage(
  threadId: string,
  text: string,
  opts?: { isolationKey?: string; deliveryState?: "sending" | "sent" | "failed" | "unverified"; takeOver?: boolean },
): boolean {
  const clean = text.trim();
  const current = currentPhoneThread(assistantPhoneStore.get(), threadId);
  if (!clean || !current) return false;
  const now = new Date();
  const timeLabel = `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;
  const draftKey = opts?.isolationKey ?? threadId;
  const nextTakenOver = opts?.takeOver === false ? current.takenOver : true;
  assistantPhoneStore.set((s) => ({
    ...s,
    draftsByKey: { ...s.draftsByKey, [draftKey]: "" },
    threads: s.threads.map((t) => {
      if (t !== current) return t;
      const msg: AssistantPhoneMessage = {
        id: `owner_${Date.now()}_${t.messages.length + 1}`,
        senderKind: "owner_takeover",
        senderName: "你",
        text: clean,
        timeLabel,
        statusTag:
          opts?.deliveryState === "unverified"
            ? "状态待核实"
            : opts?.deliveryState === "failed"
            ? "发送失败"
            : "你代发",
        deliveryState: opts?.deliveryState ?? "sent",
      };
      return {
        ...t,
        takenOver: nextTakenOver,
        status: nextTakenOver ? "taken_over" : "replied",
        lastMessageAt: now.getTime(),
        timeLabel,
        senderSummary: "你代发",
        snippet: clean.slice(0, 72),
        messages: [...t.messages, msg],
      };
    }),
  }));
  return true;
}

export function resolveAssistantPhoneApproval(
  threadId: string,
  approvalId: string,
  action: "approved" | "edited_and_sent" | "rejected",
  finalText?: string,
  deliveryState: "sent" | "failed" | "unverified" = "sent",
): boolean {
  const cur = assistantPhoneStore.get();
  const current = currentPhoneThread(cur, threadId);
  if (!current?.pendingApproval || current.pendingApproval.approvalId !== approvalId || current.pendingApproval.resolved) return false;
  const receipt = JSON.stringify([
    current.assistantId, current.assistantGeneration, current.channel, current.bindingId,
    current.bindingVersion, current.connectorId, threadId, approvalId,
  ]);
  if (cur.settledApprovalIds[receipt]) return false;
  const now = new Date();
  const timeLabel = `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;

  assistantPhoneStore.set((s) => {
    if (s.settledApprovalIds[receipt]) return s;
    return {
      ...s,
      editingApprovalId: null,
      approvalEditText: "",
      settledApprovalIds: { ...s.settledApprovalIds, [receipt]: action },
      threads: s.threads.map((t) => {
        if (t !== current || !t.pendingApproval || t.pendingApproval.approvalId !== approvalId) return t;
        const sentText = (finalText ?? t.pendingApproval.draftText).trim();
        const tag =
          deliveryState === "unverified"
            ? "状态待核实"
            : deliveryState === "failed"
            ? "发送失败"
            : action === "edited_and_sent"
            ? "修改后已发"
            : "已确认发出";
        const nextMessages =
          action === "rejected"
            ? t.messages
            : [
                ...t.messages,
                {
                  id: `ap_sent_${approvalId}`,
                  senderKind: (action === "edited_and_sent"
                    ? "owner_takeover"
                    : "assistant") as AssistantPhoneMessage["senderKind"],
                  senderName: action === "edited_and_sent" ? "你" : "助理",
                  text: sentText,
                  timeLabel,
                  statusTag: tag,
                  deliveryState,
                },
              ];
        return {
          ...t,
          status: t.takenOver ? "taken_over" : action === "rejected" ? "unreplied" : "replied",
          lastMessageAt: action === "rejected" ? t.lastMessageAt : now.getTime(),
          timeLabel: action === "rejected" ? t.timeLabel : timeLabel,
          snippet: action === "rejected" ? t.snippet : sentText.slice(0, 72),
          messages: nextMessages,
          pendingApproval: { ...t.pendingApproval, resolved: action },
        };
      }),
    };
  });
  return true;
}

export function startEditingPhoneApproval(approvalId: string, initialText: string): void {
  assistantPhoneStore.set((s) => ({
    ...s,
    editingApprovalId: approvalId,
    approvalEditText: initialText,
  }));
}

export function setEditingPhoneApprovalText(text: string): void {
  assistantPhoneStore.set((s) => ({ ...s, approvalEditText: text }));
}

export function cancelEditingPhoneApproval(): void {
  assistantPhoneStore.set((s) => ({ ...s, editingApprovalId: null, approvalEditText: "" }));
}

export function requestPromoteToMainChat(threadId: string, snippet: string): void {
  assistantPhoneStore.set((s) => ({ ...s, promotePreview: { threadId, snippet } }));
}

export function clearPromoteToMainChat(): void {
  assistantPhoneStore.set((s) => ({ ...s, promotePreview: null }));
}

export function applyAssistantPhonePreviewSeed(seed: AssistantPhonePreviewSeed): void {
  assistantPhoneStore.set((s) => ({
    ...s,
    open: seed.open ?? s.open,
    presenceMode: seed.presenceMode ?? (seed.open ? "pinned" : "collapsed"),
    activeAssistantId: seed.activeAssistantId ?? "main",
    activeChannel: seed.activeChannel ?? "all",
    activeAccountId: seed.activeAccountId ?? null,
    activeThreadId: seed.activeThreadId ?? null,
    assistants: seed.assistants ?? s.assistants,
    accounts: seed.accounts ?? s.accounts,
    threads: seed.threads ?? s.threads,
    liveActivity: seed.liveActivity ?? null,
    previewActive: true,
    previewOnlineCount: seed.onlineChannelCount ?? null,
    settledApprovalIds: {},
    editingApprovalId: null,
    promotePreview: null,
    accountRosterOpen: false,
    lightboxImage: null,
  }));
}

export function resetAssistantPhoneSession(): void {
  assistantPhoneStore.set(() => ({ ...INITIAL_STATE }));
}

export const clearAssistantPhonePreviewSeed = resetAssistantPhoneSession;

export function hydrateSocialPhoneSnapshot(snapshot: {
  assistants: AssistantPhoneIdentityOption[];
  accounts: AssistantPhoneAccount[];
  threads: AssistantPhoneThread[];
  onlineChannelCount: number;
  recentActivity?: AssistantPhoneLiveActivity[];
}): void {
  assistantPhoneStore.set((s) => {
    if (s.previewActive) return s;
    const activeExists = snapshot.assistants.some((a) => a.id === s.activeAssistantId);
    const previous = currentPhoneThread(s, s.activeThreadId);
    const next = currentPhoneThread({ ...s, threads: snapshot.threads }, s.activeThreadId);
    const retained = activeExists && next && (!previous || samePhoneThread(next, previous));
    let recentTracesByAssistant = s.recentTracesByAssistant ?? {};
    for (const act of snapshot.recentActivity ?? []) {
      if (act?.opId && act.assistantId && isPhoneReceipt(act)) {
        recentTracesByAssistant = recordAssistantPhoneTerminalTrace(recentTracesByAssistant, act);
      }
    }
    return {
      ...s,
      activeThreadId: retained ? s.activeThreadId : null,
      serverBacked: true,
      assistants: snapshot.assistants,
      accounts: snapshot.accounts,
      threads: snapshot.threads,
      recentTracesByAssistant,
      previewOnlineCount: snapshot.onlineChannelCount,
      activeAssistantId: activeExists ? s.activeAssistantId : snapshot.assistants[0]?.id ?? "main",
    };
  });
}

export function upsertSocialPhoneThread(thread: AssistantPhoneThread): void {
  assistantPhoneStore.set((s) => {
    if (s.previewActive || !s.serverBacked) return s;
    // A response may arrive after a rebind, another read or an identity removal.
    // Only full snapshots can introduce a room; a receipt cannot revive it.
    const previous = s.threads.find(t => samePhoneThread(t, thread));
    if (!previous || (previous.lastMessageAt ?? 0) > (thread.lastMessageAt ?? 0)) return s;
    const account = threadAccount(previous, s.accounts);
    const delta = thread.unreadCount - previous.unreadCount;
    const accounts = !account || !delta ? s.accounts : s.accounts.map(a => a !== account ? a :
      { ...a, unreadCount: Math.max(0, a.unreadCount + delta) });
    const merged: AssistantPhoneThread = {
      ...thread,
      ...(!thread.accountAvatarUrl && previous.accountAvatarUrl ? { accountAvatarUrl: previous.accountAvatarUrl } : {}),
      ...(!thread.groupAvatarUrl && previous.groupAvatarUrl ? { groupAvatarUrl: previous.groupAvatarUrl } : {}),
    };
    return { ...s, accounts, threads: s.threads.map(t => t === previous ? merged : t) };
  });
}
