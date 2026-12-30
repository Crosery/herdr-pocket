import type { RosterMemberItem } from "./botRosterFocus";
import type { BotRoomRecord } from "./botRoomGuards";

type SearchRow = {
  entry: {
    projectId: string;
    bot: Pick<RosterMemberItem["bot"], "projectId" | "name" | "specialty" | "skills">;
  };
};
type SearchRoom = Pick<BotRoomRecord, "roomId" | "kind" | "directBotId" | "topicName">;
type TopicHit = { searchRoomId: string; searchTopic: string };
export type RosterSearchHit<T> = T & (TopicHit | { searchRoomId?: undefined; searchTopic?: undefined });

const fold = (text: string) => text.trim().normalize("NFKC").toLowerCase();

/** Only public profile fields and direct-topic labels are searchable. Keep roster
 * order and route by opaque IDs, never by a possibly shared display name. */
export function filterRosterBySearch<T extends SearchRow>(
  entries: readonly T[],
  rooms: readonly SearchRoom[],
  query: string,
): RosterSearchHit<T>[] {
  const term = fold(query);
  if (!term) return [...entries];

  const byRoom = directRoomIndex(rooms);
  const byOwner = new Map<string, TopicHit[]>();
  for (const [searchRoomId, room] of byRoom) {
    const topic = room.topicName?.trim() || "默认话题";
    if (!room.directBotId || !fold(topic).includes(term)) continue;
    const matches = byOwner.get(room.directBotId) ?? [];
    matches.push({ searchRoomId, searchTopic: topic });
    byOwner.set(room.directBotId, matches);
  }

  const hits: RosterSearchHit<T>[] = [];
  for (const row of entries) {
    const { projectId, bot } = row.entry;
    if (projectId !== bot.projectId) continue;
    const matches = (text?: string) => !!text && fold(text).includes(term);
    if (matches(bot.name) || matches(bot.specialty) || bot.skills?.some(matches)) hits.push(row);
    for (const topic of byOwner.get(projectId) ?? []) hits.push({ ...row, ...topic });
  }
  return hits;
}

// One ambiguous ID must not be used for a preview, an alert or navigation.
export function directRoomIndex<T extends SearchRoom>(rooms: readonly T[]): Map<string, T> {
  const byId = new Map<string, T>();
  const conflicts = new Set<string>();
  for (const room of rooms) {
    const id = room.roomId;
    if (!id?.trim() || conflicts.has(id)) continue;
    const prior = byId.get(id);
    if (room.kind !== "direct" || !room.directBotId?.trim() ||
        (prior && (prior.directBotId !== room.directBotId || prior.topicName !== room.topicName))) {
      byId.delete(id);
      conflicts.add(id);
    } else {
      byId.set(id, room);
    }
  }
  return byId;
}
