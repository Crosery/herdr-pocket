import type { Agent } from "./agentIdentity.ts";
import type { RewindTurnSummary } from "./sessionContracts.ts";

type Owner = Pick<Agent, "key" | "deviceId" | "harness" | "sessionKey" | "programPid" | "sessionClearedAt" | "isShell" | "exitedToShell">;
export interface RewindTarget {
  owner: string;
  eventId: string | null;
  original?: RewindTurnSummary;
}

/** Do not include the latest turn counter: an ordinary append is not a new terminal. */
export function rewindOwner(agent: Owner): string {
  return JSON.stringify([agent.key, agent.deviceId, agent.harness, agent.sessionKey, agent.programPid,
    agent.sessionClearedAt, !!agent.isShell, !!agent.exitedToShell]);
}

/** The visible result owns the action. Undo distance still uses the original chronology. */
export function rewindSelection(turns: readonly RewindTurnSummary[], query: string, id: string | null) {
  const q = query.trim().toLowerCase();
  const visible = (q
    ? turns.filter(t => t.text.toLowerCase().includes(q) || `第 ${t.turnIndex} 轮`.includes(q) || `#${t.turnIndex}` === q)
    : [...turns]).reverse();
  // A filter is an intentional change. A missing original ID is not.
  const lost = Boolean(id && !turns.some(t => t.eventId === id));
  const selected = lost ? null : visible.find(t => t.eventId === id) ?? visible[0] ?? null;
  const index = selected ? turns.indexOf(selected) : -1;
  return {
    visible, selected, priorCount: Math.max(0, index),
    stepsBack: index < 0 ? 1 : Math.min(50, turns.length - index),
    noMatch: lost || (!!q && !selected),
  };
}

/** Take the snapshot on the user's gesture, never when a failed operation is retried. */
export function captureRewindTarget(
  agent: Owner | ReturnType<typeof rewindOwner>,
  turns: readonly RewindTurnSummary[],
  requested?: string | null,
  query = "",
): RewindTarget {
  const target = requested ? turns.find(t => t.eventId === requested) : rewindSelection(turns, query, null).selected;
  return {
    owner: typeof agent === "string" ? agent : rewindOwner(agent),
    eventId: requested ?? target?.eventId ?? null,
    ...(target ? { original: { ...target } } : {}),
  };
}

export function lockedRewindSelection(
  target: RewindTarget | null | undefined,
  agent: Owner,
  turns: readonly RewindTurnSummary[],
  view: ReturnType<typeof rewindSelection>,
) {
  const ownerChanged = Boolean(target && target.owner !== rewindOwner(agent));
  const previous = target?.original;
  const selected = view.selected;
  const present = target?.eventId ? turns.find(t => t.eventId === target.eventId) : null;
  let reason: string | undefined;
  if (ownerChanged) reason = "会话或终端已切换，请关闭后重新选择回退点";
  else if (target?.eventId && (!previous || !present || present.eventId !== previous.eventId ||
    present.ts !== previous.ts || present.text !== previous.text || present.session !== previous.session ||
    turns.some(t => t !== present && t.eventId === previous.eventId))) {
    reason = "原消息已变化或不可见，请重新选择回退点";
  }
  const blocked = !target || Boolean(reason) || !target.eventId || !selected || selected !== present;
  return {
    ...view, ownerChanged, reason,
    selected: blocked ? null : selected,
    noMatch: blocked || view.noMatch,
    priorCount: blocked ? 0 : view.priorCount,
    stepsBack: blocked ? 0 : view.stepsBack,
  };
}

/** Keep all indentation, whitespace-only edits, line endings and the cursor's draft intact. */
export function restoreComposerDraftWithRewind(existingDraft: string, rewindText: string): string {
  if (!rewindText.trim()) return existingDraft;
  if (!existingDraft || existingDraft === rewindText || existingDraft.trim() === "/rewind") return rewindText;
  return `${rewindText}\n\n${existingDraft}`;
}

/** Per-dialog ticket. Disable stale event handlers and double taps synchronously,
 * freeze the list during I/O, and refuse to mutate a replacement session on receipt. */
export function createRewindGuard() {
  let current: RewindTarget | null = null;
  let invalid: RewindTarget | null = null;
  let pending: { target: RewindTarget; turns: RewindTurnSummary[] } | undefined;
  return {
    get busy() { return Boolean(pending); },
    turns(live: RewindTurnSummary[]) { return pending?.turns ?? live; },
    review(open: boolean, target: RewindTarget | null, owner: Owner, turns: RewindTurnSummary[],
      view: ReturnType<typeof rewindSelection>) {
      const selection = lockedRewindSelection(target, owner, turns, view);
      if (!open) {
        current = invalid = null;
        pending = undefined;
      } else {
        if (selection.reason) invalid = target;
        current = selection.noMatch || invalid === target ? null : target;
      }
      if (!target || target !== invalid || selection.reason) return selection;
      return { ...selection, reason: "回退点已失效，请重新选择", selected: null, noMatch: true };
    },
    ready(target: RewindTarget | null) { return !!target && target === current && !pending; },
    begin(target: RewindTarget | null, turns: RewindTurnSummary[]) {
      if (!target || target !== current || pending) return false;
      pending = { target, turns };
      return true;
    },
    accepts(target: RewindTarget | null) { return !!target && pending?.target === target && current === target; },
    finish(target: RewindTarget | null) {
      if (pending?.target !== target) return false;
      pending = undefined;
      return true;
    },
    drop() {
      pending = undefined;
      current = invalid = null;
    },
  };
}

/** hostd accepts 1..50 steps; single-step adapters must not silently undo today's work instead. */
export function rewindUndoBlocked(turnCount: number, priorCount: number, supportsSteps?: boolean): string | undefined {
  const steps = turnCount - priorCount;
  if (steps > 1 && !supportsSteps) return "原生撤销只支持最近一轮";
  if (steps > 50) return "原生撤销最多支持 50 轮";
}
