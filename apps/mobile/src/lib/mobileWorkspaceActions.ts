import { assistantRequest } from "./assistantTransport";
import { extractWorkspaceTasks } from "./mobileCalendar";
import { planMobilePresetSeedAndHeal } from "./mobileCalendarFilter";
import { workspaceFor } from "./mobileWorkspaceSession.ts";
import { useSettings } from "./store";

export function activeMobileWorkspace() {
  return workspaceFor(useSettings, assistantRequest);
}

/**
 * Idempotently seeds or heals daily recurring onboarding preset tasks inside Mobile's
 * synced workspace (used for Demo mode and legacy-relay fallback when `/v1/assistant/onboarding/apply`
 * is unavailable). Every seeded preset carries `{ kind: "daily", times: [HH:MM] }` and `triggerAssistant: true`.
 */
export async function applyMobileOnboardingPresets(
  presetIds: readonly string[],
  now: number = Date.now(),
): Promise<{ seededTasks: number; existingPresets: string[] }> {
  const { useAssistantWorkspace, updateWorkspaceItem } = activeMobileWorkspace();
  const existingTasks = extractWorkspaceTasks(useAssistantWorkspace.getState().entries);
  const plan = planMobilePresetSeedAndHeal(existingTasks, presetIds, now);
  for (const delId of plan.deleteIds) {
    await updateWorkspaceItem(delId, { kind: "task", value: null });
  }
  for (const task of plan.upserts) {
    await updateWorkspaceItem(task.id, { kind: "task", value: task });
  }
  return {
    seededTasks: plan.createdIds.length,
    existingPresets: plan.existingIds,
  };
}
