/** Collaboration inputs are provided by the owner, never by a bot execution bridge. */
import type { AssistantItem } from "@herdr-pocket/protocol";
import type { AssistantHost } from "./assistantPorts.ts";
import type { CollabBotModels } from "./collabBotModelResolver.ts";
import type { AssistantMemoStore } from "./memoStore.ts";
import type { SubagentRunnerFn } from "./subagentEngine.ts";

export interface CollaborationServices {
  host?: Pick<AssistantHost, "agents" | "devices" | "call">;
  items?: () => readonly AssistantItem[];
  memoStore?: Pick<AssistantMemoStore, "listReferenceableForAssistant">;
  publishAnswer?: (item: AssistantItem) => void;
  onRoomChange?: (roomId: string) => void;
  runner?: SubagentRunnerFn;
  models?: CollabBotModels;
  onClose?: () => void;
}
