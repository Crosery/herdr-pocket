import type { SocialPhoneMessage, SocialPhoneStateResponse, SocialPhoneThread } from "./socialPhoneContracts.ts";

/** Exact page membership, not a client timestamp or the latest known room id. */
export function visiblePhoneMessageIds(messages: readonly Pick<SocialPhoneMessage, "id" | "senderKind">[]): string[] {
  return messages.filter(m => m.senderKind === "external" && !!m.id).map(m => m.id);
}

type Snapshot = Partial<SocialPhoneStateResponse>;

function ownerKey(state: Snapshot, id: string) {
  const seats = state.assistants?.filter(a => a.id === id);
  if (seats?.length !== 1) return;
  const seat = seats[0]!;
  if (id !== "main" && !seat.generationUid) return;
  const keys = (state.accounts ?? []).filter(a => a.assistantId === id)
    .map(a => JSON.stringify([a.id, a.bindingId, a.connectorId, a.channel, a.ownerPaired])).sort();
  return JSON.stringify([seat.id, seat.kind, seat.generationUid, seat.generation, keys]);
}

/** One bounded first page remains compatible with older servers. Subsequent
 * pages only load inbox summaries, never entire archives in the background. */
export async function collectSocialPhonePages(
  first: Snapshot,
  request: (query: string) => Promise<Snapshot>,
): Promise<SocialPhoneThread[]> {
  if (!first.nextThreadPages?.length) return first.threads ?? [];
  const threads = [...(first.threads ?? [])];
  const ids = new Set(threads.map(t => t.id));
  const cursors = new Set<string>();
  const changed = () => new Error("手机账号或会话列表已变化，请刷新后重试");
  for (const initial of first.nextThreadPages) {
    const { assistantId } = initial;
    const owner = ownerKey(first, assistantId);
    if (!owner) continue;
    let cursor: typeof initial | undefined = initial;
    while (cursor) {
      const { before } = cursor;
      let query = "?summary=1&assistantId=" + encodeURIComponent(assistantId);
      if (before) query += "&beforeAt=" + before.at + "&beforeId=" + encodeURIComponent(before.id);
      if (cursors.has(query)) throw changed();
      cursors.add(query);
      const page = await request(query);
      if (!page.ok || !Array.isArray(page.threads) || ownerKey(page, assistantId) !== owner) throw changed();
      for (const thread of page.threads) {
        if (thread.assistantId !== assistantId || !thread.id || ids.has(thread.id)) throw changed();
        ids.add(thread.id);
        threads.push(thread);
      }
      cursor = page.nextThreadPages?.find(p => p.assistantId === assistantId);
      if (cursor && (!cursor.before || !page.threads.length)) throw changed();
    }
  }
  return threads.sort((a, b) => b.lastMessageAt - a.lastMessageAt);
}

interface RoomIdentity {
  id: string; assistantId: string; channel: string; chatType: string;
  roomId?: string; bindingId?: string; connectorId?: string; externalThreadId?: string;
}

/** Validate both the requested room and every envelope before rendering it. */
export async function readPhoneHistoryPage(
  room: RoomIdentity,
  before: string,
  generationUid: string | undefined,
  get: (suffix: string) => Promise<{ ok?: boolean; thread?: SocialPhoneThread }>,
): Promise<SocialPhoneThread> {
  const changed = () => new Error("会话或账号已变化，请刷新后重新查看");
  if (!before || !room.id || !room.roomId || !room.bindingId || !room.assistantId ||
    (room.assistantId !== "main" && !generationUid)) throw changed();
  const query = "?before=" + encodeURIComponent(before) + "&assistantId=" + encodeURIComponent(room.assistantId) +
    (generationUid ? "&generationUid=" + encodeURIComponent(generationUid) : "");
  const { ok, thread: page } = await get("/threads/" + encodeURIComponent(room.id) + "/history" + query);
  if (!ok || !page || page.id !== room.id || page.roomId !== room.roomId || page.channel !== room.channel ||
    page.bindingId !== room.bindingId || page.assistantId !== room.assistantId || page.connectorId !== room.connectorId ||
    page.chatType !== room.chatType || page.externalThreadId !== room.externalThreadId ||
    !Array.isArray(page.messages) || !page.messages.length || page.messages.length > 120 ||
    (page.beforeMessageId && page.beforeMessageId !== page.messages[0]?.id)) throw changed();
  const seen = new Set([before]);
  for (const m of page.messages) {
    if (!m.id || seen.has(m.id) || m.threadId !== room.id || m.assistantId !== room.assistantId ||
      m.roomId !== room.roomId || m.channel !== room.channel || m.bindingId !== room.bindingId) throw changed();
    seen.add(m.id);
  }
  return page;
}

type HistoryPage = { beforeMessageId?: string };
type HistoryState<Page> = { page?: Page; loading?: boolean; error?: string; path: string[] };

/** Keep only one history page and a stack of cursor ids, never a second
 * account's archive. Returning to live invalidates a delayed response. */
export class PhoneHistoryPager<Page extends HistoryPage> {
  private state: HistoryState<Page> = { path: [] };
  private listeners = new Set<() => void>();
  snapshot = () => this.state;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  private publish(next: HistoryState<Page>) {
    this.state = next;
    for (const listener of this.listeners) listener();
  }
  live = () => this.publish({ path: [] });
  async move(direction: "older" | "newer", latest: HistoryPage, load: (cursor: string) => Promise<Page>) {
    if (this.state.loading) return;
    const { page, path } = this.state;
    const older = direction === "older";
    const cursor = older ? (page ?? latest).beforeMessageId : path.at(-2);
    if (!cursor) {
      if (!older) this.live();
      return;
    }
    const pending = { page, path, loading: true };
    this.publish(pending);
    try {
      const next = await load(cursor);
      if (pending !== this.state) return;
      const nextPath = older ? [...path, cursor] : path.slice(0, -1);
      if (next.beforeMessageId && nextPath.includes(next.beforeMessageId)) throw new Error();
      this.publish({ path: nextPath, page: next });
    } catch {
      if (pending === this.state) this.publish({ page, path, error: "暂时无法加载历史消息，请重试" });
    }
  }
}
