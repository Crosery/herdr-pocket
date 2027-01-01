import { assistantRequest } from "./assistant";
import { useSettings } from "./store";
import { workspaceFor } from "./mobileWorkspaceSession.ts";

/** UI bindings use the same viewer-scoped workspace as onboarding, demo tasks, and live frames. */
export const {
  useAssistantWorkspace,
  invalidateAssistantWorkspace,
  updateWorkspaceItem,
  resolveWorkspaceConflict,
  syncAssistantWorkspace,
} = workspaceFor(useSettings, assistantRequest);
