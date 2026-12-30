import { isAgentSearchOwner, resolveAgentSearchRange, type ConvEvent } from "@herdr-pocket/protocol";
import { DEFAULT_CHAT_SEARCH_MAX_MATCHES, extractEventSearchField, searchChatEvents, type ChatSearchMatch } from "./chatSearch";
import type { PaneFindOptions, PendingChatJump } from "./paneFind";

type Owner = { key: string; deviceId: string; sessionKey?: string | null };
export type ChatFindTarget = PendingChatJump | (ChatSearchMatch & { agentKey: string; sessionKey?: string | null });
export interface ChatFindResult {
  matches: ChatSearchMatch[];
  index: number;
  needsOlder: boolean;
  error?: string;
  invalidRegex?: string;
  source?: string;
}

function unresolved(error?: string, needsOlder = false): ChatFindResult {
  return { matches: [], index: -1, needsOlder, error };
}

/** Lazily scan one immutable transcript/query pair. Stepping never rescans all message bodies. */
export function createChatFindScan(events: readonly ConvEvent[], query: string, options: Partial<PaneFindOptions>) {
  let result: ReturnType<typeof searchChatEvents> | undefined;
  return () => result ??= searchChatEvents(events, query, options);
}

export function pinChatMatch(match: ChatSearchMatch, owner: Owner): ChatFindTarget {
  return { ...match, agentKey: owner.key, sessionKey: owner.sessionKey };
}

/**
 * The numeric index is a projection, never the identity. While paging to an
 * explicit hit, inspect IDs only; don't rescan all bodies or select another hit.
 */
export function resolveChatFind(
  events: readonly ConvEvent[],
  query: string,
  options: Partial<PaneFindOptions>,
  target: ChatFindTarget | undefined,
  owner: Owner,
  scan = createChatFindScan(events, query, options),
): ChatFindResult {
  let event: ConvEvent | undefined;
  let range: { start: number; end: number } | undefined;
  if (target?.eventId) {
    if (!isAgentSearchOwner({ ...target, sessionKey: target.sessionKey ?? undefined }, owner)) {
      return unresolved("原会话已切换");
    }
    event = events.find((ev) => ev.id === target.eventId);
    if (!event) return unresolved(undefined, true);
    if ("field" in target) {
      range = target;
    } else if (target.context || target.normalizedStart !== undefined) {
      if (target.eventKind && event.kind !== target.eventKind) return unresolved("原消息已变化");
      const field = extractEventSearchField(event);
      range = field ? resolveAgentSearchRange(field.text, target) : undefined;
      if (!range) return unresolved("原文已变化，无法定位");
    }
  }

  const result = scan();
  if (result.error) return { ...unresolved(), invalidRegex: result.error };
  let matches = result.matches;
  let index = matches.length ? 0 : -1;
  if (event && target) {
    const wanted = (m: ChatSearchMatch) => m.eventId === event.id &&
      (!("field" in target) || target.field === m.field) &&
      (!range || (range.start === m.start && range.end === m.end));
    index = matches.findIndex(wanted);
    // Older pages can fill the bounded result list. Preserve the actual
    // selected range without unbounding a regex scan or changing the count.
    if (index < 0 && matches.length === DEFAULT_CHAT_SEARCH_MAX_MATCHES) {
      const exact = searchChatEvents([event], query, options).matches.find(wanted);
      if (exact) {
        index = matches.length - 1;
        matches = matches.slice();
        matches[index] = exact;
      }
    }
    if (index < 0) return unresolved("原文已变化或超出查找范围");
  }
  const selected = matches[index];
  const current = event ?? (selected && events.find((ev) => ev.id === selected.eventId));
  return { matches, index, needsOlder: false, source: current && extractEventSearchField(current)?.text };
}
