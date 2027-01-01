import { create } from "zustand";
import {
  WORKSPACE_PATH, WorkspaceReplica, createDemoWorkspace,
  type WorkspaceDocument, type WorkspacePage, type WorkspaceReceipt, type WorkspaceState,
} from "@herdr-pocket/protocol";
import { isMockServer } from "./mockFlag.ts";
import {
  WorkspaceMutationError,
  clearAllRetainedTaskDrafts,
  sanitizeWorkspaceDocument,
  type WorkspaceMutationOptions,
} from "./mobileCalendarMutation.ts";

interface WorkspaceSettings {
  getState(): { server: string | null; deviceId: string | null };
  subscribe(listener: () => void): () => void;
}

type WorkspaceRequest = <T>(path: string, init?: { body?: unknown }) => Promise<T>;

const sessions = new WeakMap<WorkspaceSettings, ReturnType<typeof createWorkspaceSession>>();

/** Share one replica and one write queue per settings store, including its viewer-switch fence. */
export function workspaceFor(settings: WorkspaceSettings, request: WorkspaceRequest) {
  const existing = sessions.get(settings);
  if (existing) return existing;
  const session = createWorkspaceSession(settings, request);
  sessions.set(settings, session);
  return session;
}

function createWorkspaceSession(useSettings: WorkspaceSettings, assistantRequest: WorkspaceRequest) {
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
  let mutationChain: Promise<void> = Promise.resolve();

  const READ_ONLY_RECONCILE_STOP = Symbol("workspace.reconcile.readonly");

  const useAssistantWorkspace = create<WorkspaceState & { pending: number; error?: string; demoMode?: boolean }>(() => ({
    ...replica.exportState(),
    pending: 0,
    demoMode: isMockServer(useSettings.getState().server),
  }));

  function publish(error?: string) {
    useAssistantWorkspace.setState({
      cursor: replica.cursor,
      entries: { ...replica.entries },
      pending: replica.pending,
      error,
      demoMode: isMockServer(useSettings.getState().server),
    });
  }

  function restoreEntrySnapshot(
    target: WorkspaceReplica,
    key: string,
    prevSnapshot: WorkspaceState["entries"][string] | undefined,
  ) {
    if (prevSnapshot === undefined) {
      delete target.entries[key];
    } else {
      target.entries[key] = prevSnapshot;
    }
  }

  function buildApi(original: WorkspaceReplica, readOnly = false) {
    const check = () => { if (original !== replica) throw Error("连接已切换"); };
    const mock = isMockServer(useSettings.getState().server);
    return {
      read: async (after: number) => {
        check();
        return mock ? demo.read(after) : assistantRequest<WorkspacePage>(`${WORKSPACE_PATH}?after=${after}`);
      },
      write: async (body: Parameters<typeof demo.write>[0]) => {
        check();
        if (readOnly) throw READ_ONLY_RECONCILE_STOP;
        return mock ? demo.write(body) : assistantRequest<WorkspaceReceipt>(WORKSPACE_PATH, { body });
      },
    };
  }

  /**
   * Performs a read-only pass against the cloud workspace without sending any writes.
   * Used after an uncertain write failure (e.g. HTTP 504 lost-ACK / timeout) to prove
   * whether the server actually committed the mutation.
   */
  async function reconcileReadOnly(original: WorkspaceReplica): Promise<void> {
    if (original !== replica) return;
    try {
      await original.sync(buildApi(original, true));
    } catch (err) {
      if (err === READ_ONLY_RECONCILE_STOP) return;
      // Read-only probe itself failed (e.g. offline/503); caller handles original write error.
    }
  }

  async function runSyncOnce(original: WorkspaceReplica, suppressErrorPublish = false): Promise<Error | null> {
    subscribed = requested = true;
    if (inFlight) await inFlight;
    if (original !== replica) return Error("连接已切换");
    let syncErr: Error | null = null;
    inFlight = (async () => {
      while (requested && original === replica) {
        requested = false;
        try {
          await original.sync(buildApi(original, false));
          if (original === replica) publish();
        } catch (err) {
          if (err === READ_ONLY_RECONCILE_STOP) continue;
          syncErr = err instanceof Error ? err : Error(String(err || "云端同步失败"));
          if (original === replica && !suppressErrorPublish) {
            publish(syncErr.message || "云端同步失败");
          }
          break;
        }
      }
    })().finally(() => { if (original === replica) inFlight = undefined; });
    await inFlight;
    return syncErr;
  }

  useSettings.subscribe(() => {
    if (currentOwner() === owner) return;
    owner = currentOwner();
    subscribed = requested = false;
    inFlight = undefined;
    mutationChain = Promise.resolve();
    clearAllRetainedTaskDrafts();
    replica = newReplica();
    demo = createDemoWorkspace();
    publish();
  });

  function invalidateAssistantWorkspace(version?: number) {
    if (subscribed && (version === undefined || version > replica.cursor)) void syncAssistantWorkspace();
  }

  function updateWorkspaceItem(
    id: string,
    rawDoc: WorkspaceDocument,
    opts?: WorkspaceMutationOptions,
  ): Promise<void> {
    const doc = sanitizeWorkspaceDocument(rawDoc);
    const original = replica;
    const run = async (): Promise<void> => {
      if (inFlight) await inFlight;
      if (original !== replica) throw Error("连接已切换");

      const key = `${doc.kind}:${id}`;
      const prevEntry = original.entries[key];
      const prevVersion = prevEntry?.version ?? 0;

      if (opts?.expectedBase !== undefined) {
        if (opts.requireExisting && (!prevEntry || prevEntry.value === null)) {
          const deletedErr = new WorkspaceMutationError(
            "deleted",
            "该任务已被其他端删除，未覆盖保存；如正在编辑，你的草稿已保留",
            { remoteValue: null, remoteVersion: prevEntry?.version },
          );
          publish(deletedErr.message);
          throw deletedErr;
        }
        if (prevVersion !== opts.expectedBase) {
          const conflictErr = new WorkspaceMutationError(
            "conflict",
            "该任务已被其他端更新（版本冲突），未覆盖对方修改",
            {
              remoteValue: prevEntry?.kind === "task" ? prevEntry.value : undefined,
              remoteVersion: prevEntry?.version,
            },
          );
          publish(conflictErr.message);
          throw conflictErr;
        }
      }

      const prevSnapshot = prevEntry ? structuredClone(prevEntry) : undefined;
      const isNoop = Boolean(prevEntry && JSON.stringify(prevEntry.value) === JSON.stringify(doc.value));
      if (!isNoop) {
        original.edit(id, doc);
      }
      const localMutation = original.entries[key]?.dirty;
      publish();

      const syncErr = await runSyncOnce(original, Boolean(opts?.strict));
      if (original !== replica) throw Error("连接已切换");

      const afterWrite = original.entries[key];
      if (syncErr && localMutation && afterWrite?.dirty === localMutation && afterWrite.sent === localMutation) {
        // Lost-ACK / timeout defense: run a read-only reconciliation before treating as failed.
        await reconcileReadOnly(original);
        if (original !== replica) throw Error("连接已切换");
      }

      const settled = original.entries[key];
      // Case 1: Confirmed committed on cloud (directly or reconciled via read-only probe after 504).
      const committed =
        !settled?.dirty &&
        !settled?.conflict &&
        (isNoop || (settled !== undefined && settled.version > prevVersion));
      if (committed) {
        publish(undefined);
        return;
      }

      // Case 2: Remote conflict detected (either before upload during read phase or via saved:false receipt).
      if (settled?.conflict) {
        const remoteRow = settled.conflict;
        if (opts?.strict) {
          original.resolve(key, "remote");
          const isDeleted = remoteRow.value === null;
          const conflictErr = new WorkspaceMutationError(
            isDeleted ? "deleted" : "conflict",
            isDeleted
              ? "该任务已被其他端删除，未覆盖保存；你的草稿已保留"
              : "该任务已被其他端更新（版本冲突），未覆盖对方修改",
            {
              remoteValue: remoteRow.kind === "task" ? remoteRow.value : undefined,
              remoteVersion: remoteRow.version,
            },
          );
          publish(conflictErr.message);
          throw conflictErr;
        }
        publish(undefined);
        return;
      }

      // Case 3: Genuine failure (503 read/write, 400 validation, network failure, etc.).
      if (syncErr) {
        if (opts?.strict) {
          restoreEntrySnapshot(original, key, prevSnapshot);
          publish(syncErr.message || "云端同步失败");
          throw syncErr;
        }
        return;
      }
    };

    const taskPromise = mutationChain.then(run, run);
    mutationChain = taskPromise.then(() => undefined, () => undefined);
    return taskPromise;
  }

  function resolveWorkspaceConflict(key: string, choice: "local" | "remote") {
    replica.resolve(key, choice);
    publish();
    return syncAssistantWorkspace();
  }

  function syncAssistantWorkspace(): Promise<void> {
    subscribed = requested = true;
    if (inFlight) return inFlight;
    const original = replica;
    inFlight = (async () => {
      while (requested && original === replica) {
        requested = false;
        try {
          await original.sync(buildApi(original, false));
          if (original === replica) publish();
        } catch (err) {
          if (err === READ_ONLY_RECONCILE_STOP) continue;
          if (original === replica) publish((err as Error).message || "云端同步失败");
          break;
        }
      }
    })().finally(() => { if (original === replica) inFlight = undefined; });
    return inFlight;
  }

  return { useAssistantWorkspace, invalidateAssistantWorkspace, updateWorkspaceItem, resolveWorkspaceConflict, syncAssistantWorkspace };
}
