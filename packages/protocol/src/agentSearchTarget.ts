/** Local hand-off between a palette hit and a transcript. Never put message text in a route. */
export interface AgentSearchHit {
  agentKey?: string;
  deviceId: string;
  sessionKey: string;
  eventId?: string;
  eventKind?: string;
  snippet: string;
  snippetPositions: readonly number[];
  /** Origin of the clipped snippet in whitespace-normalized message text (UTF-16). */
  snippetOrigin?: number;
}

export interface AgentSearchTarget {
  agentKey?: string;
  deviceId: string;
  sessionKey: string;
  eventId: string;
  eventKind?: string;
  query: string;
  normalizedStart?: number;
  context?: { text: string; offset: number };
}

const tokenMax = 200;

/**
 * Use the hit's actual highlighted text, not the original query language. A
 * palette query may contain filters, pinyin, fuzzy or non-adjacent terms.
 */
export function buildAgentSearchTarget(hit: AgentSearchHit): AgentSearchTarget | undefined {
  if (!hit.eventId?.trim() || !hit.sessionKey || !hit.deviceId) return;
  const text = hit.snippet;
  let start = -1;
  let end = -1;
  let run = -1;
  let last = -2;
  for (const pos of hit.snippetPositions) {
    if (!Number.isInteger(pos) || pos < 0 || pos >= text.length || /\s/.test(text[pos]!)) continue;
    if (last + 1 !== pos) run = pos;
    last = pos;
    if (pos + 1 - run > end - start) {
      start = run;
      end = pos + 1;
    }
  }
  if (start === -1) return;
  if (start > 0 && /[\uDC00-\uDFFF]/.test(text[start]!)) start--;
  end = Math.min(end, start + tokenMax);
  if (end < text.length && /[\uDC00-\uDFFF]/.test(text[end]!)) end++;
  const query = text.slice(start, end);
  const precise = hit.eventKind === "user_message" || hit.eventKind === "assistant_message" || hit.eventKind === "reasoning";
  const normalizedStart = hit.snippetOrigin === undefined ? undefined : hit.snippetOrigin + start;
  const left = Math.max(text.startsWith("…") ? 1 : 0, start - 36);
  const right = Math.min(text.endsWith("…") ? text.length - 1 : text.length, end + 36);
  return {
    ...(hit.agentKey ? { agentKey: hit.agentKey } : {}),
    deviceId: hit.deviceId, sessionKey: hit.sessionKey, eventId: hit.eventId, eventKind: hit.eventKind, query,
    ...(precise && normalizedStart !== undefined && normalizedStart >= 0
      ? { normalizedStart }
      : { context: { text: text.slice(left, right), offset: start - left } }),
  };
}

export function isAgentSearchOwner(
  target: Partial<AgentSearchTarget>,
  owner: { key: string; deviceId: string; sessionKey?: string | null },
): boolean {
  return (!target.agentKey || target.agentKey === owner.key) &&
    (!target.deviceId || target.deviceId === owner.deviceId) &&
    (!target.sessionKey || target.sessionKey === owner.sessionKey);
}

/** Convert a normalized, nonspace position back to the original UTF-16 coordinate. */
function rawPosition(text: string, normalizedStart: number): number {
  let index = text.search(/\S/);
  if (index < 0) return -1;
  for (let n = 0; n < normalizedStart && index < text.length; n++) {
    if (/\s/.test(text[index]!)) {
      do index++; while (index < text.length && /\s/.test(text[index]!));
    } else index++;
  }
  return index;
}

/** A stale range or ambiguous remote snippet must not silently choose the first occurrence. */
export function resolveAgentSearchRange(
  text: string,
  target: Pick<AgentSearchTarget, "query" | "normalizedStart" | "context">,
): { start: number; end: number } | undefined {
  const { query, normalizedStart, context } = target;
  if (!query) return;
  let start = normalizedStart === undefined ? text.indexOf(query) : rawPosition(text, normalizedStart);
  if (start < 0 || !text.startsWith(query, start)) return;
  if (normalizedStart === undefined && text.indexOf(query, start + 1) >= 0) {
    if (!context?.text) return;
    const flat = text.replace(/\s+/g, " ").trim();
    const at = flat.indexOf(context.text);
    if (at < 0 || flat.indexOf(context.text, at + 1) >= 0) return;
    start = rawPosition(text, at + context.offset);
    if (start < 0 || !text.startsWith(query, start)) return;
  }
  return { start, end: start + query.length };
}

/** Per-jump budget, separate from manual scrolling. Duplicate/looping cursors are terminal. */
export function createAgentSearchPager(maxPages = 64) {
  const seen = new Set<string>();
  return (cursor: string | null | undefined): string | undefined => {
    if (!cursor) return "已到可读取的历史起点，未找到原消息";
    if (seen.has(cursor)) return "历史分页未前进，无法定位原消息";
    if (seen.size >= maxPages) return "已达自动定位上限，请手动加载更早消息";
    seen.add(cursor);
    return undefined;
  };
}
