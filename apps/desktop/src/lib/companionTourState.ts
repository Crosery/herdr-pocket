import type { AssistantPhoneState } from "./assistantPhoneTypes";
import type { PhoneSkinState } from "./phoneSkinStore";

const phoneKeys = [
  "open", "presenceMode", "activeAssistantId", "activeChannel", "activeAccountId", "activeThreadId",
  "accountRosterOpen", "accountSearchQuery", "editingApprovalId", "approvalEditText", "promotePreview",
  "lightboxImage", "hoverPaused", "lastCloseWasManual", "scrollByKey",
] as const;
const skinKeys = ["tryOnSkinId", "tryOnTargetAssistantId", "tryOnDraft", "tryOnHoldOriginal"] as const;
const pick = <T extends object, K extends keyof T>(source: T, keys: readonly K[]): Pick<T, K> =>
  Object.fromEntries(keys.map(k => [k, source[k]])) as Pick<T, K>;

/** Never roll back incoming events, replies, drafts, approval decisions or persisted appearance.
 * Navigation clears the edit form but does not mutate the per-thread composer drafts. */
export function snapshotPhoneTour(phone: AssistantPhoneState, skin: PhoneSkinState, server: string | null) {
  const ui = pick(phone, phoneKeys);
  const generation = phone.assistants.find(a => a.id === ui.activeAssistantId)?.generation;
  return {
    tryOn: pick(skin, skinKeys),
    restore(current: AssistantPhoneState, currentServer: string | null) {
      if (currentServer !== server || phone.previewActive !== current.previewActive) return null;
      const active = current.assistants.find(a => a.id === ui.activeAssistantId);
      if (current.assistants.length && !active || generation !== active?.generation) return null;
      const result = { ...ui };
      if (result.activeThreadId && !current.threads.some(t =>
        t.id === result.activeThreadId && t.assistantId === ui.activeAssistantId)) result.activeThreadId = null;
      if (result.editingApprovalId && current.settledApprovalIds[result.editingApprovalId]) {
        result.editingApprovalId = null;
        result.approvalEditText = "";
      }
      return result;
    },
  };
}

/** A modal evaluates outside clicks after React's click handler. By then a Next
 * button can be detached and no longer have a tour ancestor. Keep the initial
 * press inside the coach; the following click still performs the real action. */
export function guardPhoneTourPress(
  event: Pick<PointerEvent, "preventDefault" | "stopPropagation">,
  onCoach: boolean,
) {
  if (!onCoach) return;
  event.preventDefault();
  event.stopPropagation();
}
