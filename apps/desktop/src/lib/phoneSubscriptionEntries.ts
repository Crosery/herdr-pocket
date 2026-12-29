import type { AssistantConnectorConfig } from "@herdr-pocket/protocol";
import type { AssistantSourcesState } from "./assistantSourcesStore";
import { pocketSource, type UpstreamFeed } from "./taskBoardStore";

export interface PhoneSubscriptionEntry {
  id: string;
  name: string;
  enabled: boolean;
  error?: boolean;
}

/** A board source is authoritative even when disabled: a legacy connector
 * with the same label must not silently turn it back on in the shared count. */
export function phoneSubscriptionEntries(
  { pocketInternalEnabled, sources }: AssistantSourcesState,
  feeds: readonly UpstreamFeed[],
  connectors?: readonly AssistantConnectorConfig[],
): PhoneSubscriptionEntry[] {
  const linked = new Map(feeds.map(feed => [feed.id, feed]));
  const internal = pocketSource(pocketInternalEnabled);
  const entries: PhoneSubscriptionEntry[] = [
    { id: internal.id, name: "工作动态", enabled: internal.enabled },
  ];
  for (const source of sources) {
    const feed = source.linkedFeedId ? linked.get(source.linkedFeedId) : undefined;
    const enabled = source.enabled && feed?.enabled !== false;
    entries.push({
      id: source.id,
      name: source.name,
      enabled,
      error: enabled && Boolean(source.lastError || feed?.lastError || (source.linkedFeedId && !feed)),
    });
  }
  const names = new Set(entries.map(entry => entry.name.trim()));
  for (const c of connectors ?? []) {
    const subscription = c.role ? c.role === "subscription" : ["rss", "calendar", "webhook"].includes(c.kind);
    const name = c.label.trim();
    if (!subscription || names.has(name)) continue;
    names.add(name);
    const enabled = c.enabled && c.liveState !== "paused";
    entries.push({
      id: c.id,
      name,
      enabled,
      error: enabled && (c.lastTestOk === false || c.liveState === "failed" || c.liveState === "expired"),
    });
  }
  return entries;
}
