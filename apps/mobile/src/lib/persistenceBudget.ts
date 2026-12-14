// Both mobile outboxes reserve this many JSON UTF-16 code units for { byAgent }
// to leave room for the storage envelope below Android's CursorWindow limit.
const MAX_CHARS = 1_500_000;

/** Apply the budget to private persistence copies only, never to live messages. */
export function fitPersistenceBudget<T extends { pictures?: readonly unknown[] }>(
  byAgent: Record<string, T[]>,
  timestamp: (item: T) => number,
  stripPictures: (item: T) => void,
): Record<string, T[]> {
  const keys = Object.keys(byAgent);
  const images: { item: T; size: number }[] = [];
  // Count the wrapper, commas and exact escaped keys/items. The callers omit
  // empty lists. Serializing individual records bounds scratch space to one row.
  let size = '{"byAgent":{}}'.length + Math.max(0, keys.length - 1);
  for (const key of keys) {
    const list = byAgent[key]!;
    size += JSON.stringify(key).length + ":[]".length + list.length - 1;
    for (const item of list) {
      const chars = JSON.stringify(item).length;
      size += chars;
      if (item.pictures?.length) images.push({ item, size: chars });
    }
  }
  if (size <= MAX_CHARS) return byAgent;

  // Stable oldest-first degradation preserves text and state before dropping rows.
  images.sort((a, b) => timestamp(a.item) - timestamp(b.item));
  for (const entry of images) {
    stripPictures(entry.item);
    size += JSON.stringify(entry.item).length - entry.size;
    if (size <= MAX_CHARS) return byAgent;
  }

  // Only queue heads compete for eviction. A reordered prompt cannot leave
  // before the newest timestamp ahead of it. Sorting these prefix maxima
  // stably reproduces repeated head selection, including ties by agent order.
  const heads: { key: string; index: number; at: number }[] = [];
  for (const key of keys) {
    const list = byAgent[key]!;
    let at = -Infinity;
    for (let index = 0; index < list.length; index++) {
      at = Math.max(at, timestamp(list[index]!));
      if (!(at < Infinity)) break;
      heads.push({ key, index, at });
    }
  }
  heads.sort((a, b) => a.at - b.at);
  const trimmed = new Map<string, number>();
  let remaining = keys.length;
  for (const { key, index } of heads) {
    if (size <= MAX_CHARS || !key) break;
    const list = byAgent[key]!;
    size -= JSON.stringify(list[index]).length;
    if (index + 1 < list.length) {
      size -= 1; // One fewer item separator.
      trimmed.set(key, index + 1);
    } else {
      size -= JSON.stringify(key).length + ":[]".length + (remaining > 1 ? 1 : 0);
      remaining--;
      delete byAgent[key];
      trimmed.delete(key);
    }
  }
  for (const [key, count] of trimmed) byAgent[key] = byAgent[key]!.slice(count);
  return byAgent;
}
