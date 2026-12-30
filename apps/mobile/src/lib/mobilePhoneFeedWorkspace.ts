import { WorkspaceReplica, WORKSPACE_PATH, type WorkspacePage, type WorkspaceState } from "@herdr-pocket/protocol";
import { assistantRequest } from "./assistant";
import { updateWorkspaceItem, useAssistantWorkspace } from "./assistantWorkspace";
import { formatDateKey } from "./mobileCalendar";
import { importedFeedTask, phoneFeedSources, phoneFeedTask, savedFeedDirectory, type PhoneFeedStory } from "./mobilePhoneFeed";

/** A deliberate directory lookup, not a calendar subscription. Never drains
 * pending calendar writes or registers a background reload. */
export async function loadPhoneFeedDirectory(current: () => boolean, signal?: AbortSignal): Promise<WorkspaceState["entries"]> {
  const replica = new WorkspaceReplica();
  let pages = 0;
  await replica.sync({
    read: async after => {
      if (!current() || ++pages > 32) throw Error("订阅目录不可用");
      const page = await assistantRequest<WorkspacePage>(WORKSPACE_PATH + "?after=" + after, { signal, timeoutMs: 8000 });
      if (!current()) throw Error("连接已切换");
      return page;
    },
    write: async () => { throw Error("订阅目录为只读"); },
  });
  return savedFeedDirectory(replica.entries);
}

export async function savePhoneFeedTask(item: PhoneFeedStory, current: () => boolean, signal?: AbortSignal) {
  // Revalidate the exact subscription revision before issuing the write.
  const directory = await loadPhoneFeedDirectory(current, signal);
  if (!current() || !phoneFeedSources(directory).some(s => s.key === item.sourceKey)) throw Error("订阅已变更");
  if (importedFeedTask(directory, item)) return;
  const now = Date.now();
  const task = phoneFeedTask(item, formatDateKey(now), now);
  await updateWorkspaceItem(task.id, { kind: "task", value: task }, { strict: true, expectedBase: 0 });
  if (!current() || !importedFeedTask(useAssistantWorkspace.getState().entries, item)) throw Error("未确认任务写入");
}
