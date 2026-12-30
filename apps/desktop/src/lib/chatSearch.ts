import type { ConvEvent } from "@herdr-pocket/protocol";
import { buildSafeSearchMatcher, DEFAULT_PANE_FIND_OPTIONS, type PaneFindOptions } from "./paneFind";

export type ChatSearchField = "text" | "reasoning" | "tool_input" | "tool_output" | "system";

export interface ChatSearchMatch {
  id: string;
  eventId: string;
  field: ChatSearchField;
  matchIndexInField: number;
  start: number;
  end: number;
  snippet: string;
}

export interface ChatSearchResult {
  matches: ChatSearchMatch[];
  matchedEventIds: Set<string>;
  error?: string;
}

/** Default ceiling on matches so 10k-event transcripts stay O(N) and <15ms. */
export const DEFAULT_CHAT_SEARCH_MAX_MATCHES = 2_000;
/** Cap per-field scan length to avoid catastrophic regex backtracking on minified blobs. */
const MAX_FIELD_SCAN_CHARS = 20_000;
/** Characters of context shown before/after each match inside `snippet`. */
const SNIPPET_CONTEXT_BEFORE = 36;
const SNIPPET_CONTEXT_AFTER = 64;

/** Weak cache for serialized `tool_call.input` objects so incremental typing avoids re-stringifying. */
const toolInputTextCache = new WeakMap<object, string>();

function serializeToolInput(name: string, input: unknown): string {
  let body = "";
  if (typeof input === "string") {
    body = input;
  } else if (input !== null && input !== undefined) {
    if (typeof input === "object") {
      const cached = toolInputTextCache.get(input);
      if (cached !== undefined) {
        body = cached;
      } else {
        try {
          const raw = JSON.stringify(input) ?? "";
          body = raw.length > MAX_FIELD_SCAN_CHARS ? raw.slice(0, MAX_FIELD_SCAN_CHARS) : raw;
        } catch {
          body = "";
        }
        toolInputTextCache.set(input, body);
      }
    } else {
      body = String(input);
    }
  }
  if (!name) return body;
  return body ? `${name} ${body}` : name;
}

export function extractEventSearchField(
  ev: ConvEvent,
): { field: ChatSearchField; text: string } | null {
  switch (ev.kind) {
    case "user_message":
    case "assistant_message":
      return ev.text ? { field: "text", text: ev.text } : null;
    case "reasoning":
      return ev.text ? { field: "reasoning", text: ev.text } : null;
    case "tool_call": {
      const text = serializeToolInput(ev.name || "", ev.input);
      return text ? { field: "tool_input", text } : null;
    }
    case "tool_result":
      return ev.output ? { field: "tool_output", text: ev.output } : null;
    case "system": {
      const text =
        ev.summary && ev.text && !ev.text.includes(ev.summary)
          ? `${ev.summary}\n${ev.text}`
          : ev.text || ev.summary || "";
      return text ? { field: "system", text } : null;
    }
    default:
      return null;
  }
}

function buildMatchSnippet(text: string, start: number, end: number): string {
  const sliceStart = Math.max(0, start - SNIPPET_CONTEXT_BEFORE);
  const sliceEnd = Math.min(text.length, end + SNIPPET_CONTEXT_AFTER);
  const body = text.slice(sliceStart, sliceEnd).replace(/\s+/g, " ").trim();
  const prefix = sliceStart > 0 ? "…" : "";
  const suffix = sliceEnd < text.length ? "…" : "";
  return `${prefix}${body}${suffix}`;
}

/**
 * Pure, zero-DOM search engine over `ConvEvent[]` transcripts.
 * Searches user/assistant text, reasoning, tool_call name & input (string or JSON),
 * tool_result output, and system text, capping results at `maxMatches` (`2,000` by default).
 */
export function searchChatEvents(
  events: readonly ConvEvent[],
  query: string,
  opts?: Partial<PaneFindOptions>,
  maxMatches = DEFAULT_CHAT_SEARCH_MAX_MATCHES,
): ChatSearchResult {
  const matches: ChatSearchMatch[] = [];
  const matchedEventIds = new Set<string>();

  if (!query || events.length === 0) {
    return { matches, matchedEventIds };
  }

  const cap = Number.isFinite(maxMatches) && maxMatches > 0 ? Math.floor(maxMatches) : DEFAULT_CHAT_SEARCH_MAX_MATCHES;
  const resolvedOpts: PaneFindOptions = {
    caseSensitive: Boolean(opts?.caseSensitive ?? DEFAULT_PANE_FIND_OPTIONS.caseSensitive),
    wholeWord: Boolean(opts?.wholeWord ?? DEFAULT_PANE_FIND_OPTIONS.wholeWord),
    regex: Boolean(opts?.regex ?? DEFAULT_PANE_FIND_OPTIONS.regex),
  };

  const compiled = buildSafeSearchMatcher(query, resolvedOpts);
  if (compiled.error) {
    return { matches, matchedEventIds, error: compiled.error };
  }
  const regex = compiled.regex;
  if (!regex) {
    return { matches, matchedEventIds };
  }

  const useLiteralFastPath = !resolvedOpts.regex && !resolvedOpts.wholeWord;
  const literalNeedle = resolvedOpts.caseSensitive ? query : query.toLowerCase();
  const literalLen = literalNeedle.length;

  for (let i = 0; i < events.length; i += 1) {
    const ev = events[i];
    if (!ev) continue;
    const extracted = extractEventSearchField(ev);
    if (!extracted) continue;

    const rawText = extracted.text;
    const haystack =
      rawText.length > MAX_FIELD_SCAN_CHARS ? rawText.slice(0, MAX_FIELD_SCAN_CHARS) : rawText;

    let matchIndexInField = 0;

    if (useLiteralFastPath && literalLen > 0) {
      if (resolvedOpts.caseSensitive) {
        let pos = 0;
        while (pos <= haystack.length - literalLen) {
          const idx = haystack.indexOf(literalNeedle, pos);
          if (idx < 0) break;
          const end = idx + literalLen;
          matches.push({
            id: `${ev.id}:${extracted.field}:${matchIndexInField}`,
            eventId: ev.id,
            field: extracted.field,
            matchIndexInField,
            start: idx,
            end,
            snippet: buildMatchSnippet(haystack, idx, end),
          });
          matchedEventIds.add(ev.id);
          matchIndexInField += 1;
          if (matches.length >= cap) {
            return { matches, matchedEventIds };
          }
          pos = end;
        }
        continue;
      }

      const lowerHay = haystack.toLowerCase();
      if (lowerHay.indexOf(literalNeedle) < 0) continue;
      if (lowerHay.length === haystack.length) {
        let pos = 0;
        while (pos <= lowerHay.length - literalLen) {
          const idx = lowerHay.indexOf(literalNeedle, pos);
          if (idx < 0) break;
          const end = idx + literalLen;
          matches.push({
            id: `${ev.id}:${extracted.field}:${matchIndexInField}`,
            eventId: ev.id,
            field: extracted.field,
            matchIndexInField,
            start: idx,
            end,
            snippet: buildMatchSnippet(haystack, idx, end),
          });
          matchedEventIds.add(ev.id);
          matchIndexInField += 1;
          if (matches.length >= cap) {
            return { matches, matchedEventIds };
          }
          pos = end;
        }
        continue;
      }
      // Rare length-expanding lowercase Unicode (e.g. U+0130 "İ"): fall through to regex for exact UTF-16 spans.
    } else if (!resolvedOpts.regex && literalLen > 0) {
      // Whole-word literal pre-filter avoids running regex on non-matching events.
      if (resolvedOpts.caseSensitive) {
        if (haystack.indexOf(literalNeedle) < 0) continue;
      } else if (haystack.toLowerCase().indexOf(literalNeedle) < 0) {
        continue;
      }
    }

    regex.lastIndex = 0;
    while (matches.length < cap) {
      const m = regex.exec(haystack);
      if (!m) break;
      const len = m[0].length;
      if (len === 0) {
        regex.lastIndex += 1;
        if (regex.lastIndex > haystack.length) break;
        continue;
      }
      const start = m.index;
      const end = start + len;
      matches.push({
        id: `${ev.id}:${extracted.field}:${matchIndexInField}`,
        eventId: ev.id,
        field: extracted.field,
        matchIndexInField,
        start,
        end,
        snippet: buildMatchSnippet(haystack, start, end),
      });
      matchedEventIds.add(ev.id);
      matchIndexInField += 1;
      if (matches.length >= cap) {
        return { matches, matchedEventIds };
      }
    }
  }

  return { matches, matchedEventIds };
}

/**
 * Resolves the initial active match index for a chat search result, preferring the first
 * match belonging to `targetEventId` when specified, otherwise `0`.
 */
export function resolveInitialChatMatchIndex(
  matches: readonly ChatSearchMatch[],
  targetEventId?: string,
): number {
  if (matches.length === 0 || !targetEventId) return 0;
  const idx = matches.findIndex((m) => m.eventId === targetEventId);
  return idx >= 0 ? idx : 0;
}
