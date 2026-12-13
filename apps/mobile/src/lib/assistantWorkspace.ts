import { create } from "zustand";
import {
  WORKSPACE_PATH, WorkspaceReplica, createDemoWorkspace,
  type WorkspaceDocument, type WorkspacePage, type WorkspaceReceipt, type WorkspaceState,
} from "@herdr-pocket/protocol";
import { useSettings } from "./store";
import { isMockServer } from "./mock";
import { assistantRequest } from "./assistant";

// A viewer only subscribes once the board is opened. No invisible download of
// conversation history on every phone each time it reconnects.
const currentOwner = () => JSON.stringify([useSettings.getState().server, useSettings.getState().deviceId]);
let owner = currentOwner();
const newReplica = () => new WorkspaceReplica(undefined, () => `edit-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`);
let replica = newReplica();
let demo = createDemoWorkspace();
let subscribed = false;
let requested = false;
let inFlight: Promise<void> | undefined;
export const useAssistantWorkspace = create<WorkspaceState & { pending: number; error?: string }>(() => ({ ...replica.exportState(), pending: 0 }));
function publish(error?: string) {
  useAssistantWorkspace.setState({ cursor: replica.cursor, entries: { ...replica.entries }, pending: replica.pending, error });
}
useSettings.subscribe(() => {
  if (currentOwner() === owner) return;
  owner = currentOwner();
  subscribed = requested = false;
  inFlight = undefined;
  replica = newReplica();
  demo = createDemoWorkspace();
  publish();
});

export function invalidateAssistantWorkspace(version?: number) {
  if (subscribed && (version === undefined || version > replica.cursor)) void syncAssistantWorkspace();
}
export function updateWorkspaceItem(id: string, doc: WorkspaceDocument) {
  replica.edit(id, doc);
  publish();
  return syncAssistantWorkspace();
}
export function resolveWorkspaceConflict(key: string, choice: "local" | "remote") {
  replica.resolve(key, choice);
  publish();
  return syncAssistantWorkspace();
}
export function syncAssistantWorkspace(): Promise<void> {
  subscribed = requested = true;
  if (inFlight) return inFlight;
  const original = replica;
  const check = () => { if (original !== replica) throw Error("连接已切换"); };
  const mock = isMockServer(useSettings.getState().server);
  inFlight = (async () => {
    while (requested && original === replica) {
      requested = false;
      try {
        await original.sync({
          read: async after => { check(); return mock ? demo.read(after) : assistantRequest<WorkspacePage>(`${WORKSPACE_PATH}?after=${after}`); },
          write: async body => { check(); return mock ? demo.write(body) : assistantRequest<WorkspaceReceipt>(WORKSPACE_PATH, { body }); },
        });
        if (original === replica) publish();
      } catch (err) {
        if (original === replica) publish((err as Error).message || "云端同步失败");
        break;
      }
    }
  })().finally(() => { if (original === replica) inFlight = undefined; });
  return inFlight;
}
