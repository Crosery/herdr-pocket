import type { AssistantConfigDeepLink } from "../lib/phoneNavigation";

export type MobileTabId = "assistant" | "tasks" | "agents" | "devices" | "workbench" | "settings";
export type AssistantTool = "models" | "memories" | "plugins" | "quotas" | "voice";

export interface MobileAssistantSettingsDeepLink {
  readonly tab: AssistantConfigDeepLink;
  readonly seq: number;
  readonly returnTo?: MobileTabId;
}
