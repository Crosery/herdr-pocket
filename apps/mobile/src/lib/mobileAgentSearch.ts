import type { AgentSearchTarget } from "@herdr-pocket/protocol";

// Neither navigation state nor deep links should persist transcript text.
// Keep enough local hand-offs for briefly stacked routes, never a search history.
const tickets = new Map<string, { key: string; target: AgentSearchTarget; expires: number }>();
let serial = 0;
const ticketLifetimeMs = 120_000;
const ticketLimit = 16;

export function storeSearchTicket(key: string, target: AgentSearchTarget, now = Date.now()): string {
  const id = `${now}-${++serial}`;
  for (const [token, ticket] of tickets) {
    if (ticket.expires <= now || tickets.size >= ticketLimit) tickets.delete(token);
  }
  tickets.set(id, { key, target: { ...target }, expires: now + ticketLifetimeMs });
  return id;
}

export function discardSearchTicket(token?: string): void {
  if (token) tickets.delete(token);
}

export function resolveSearchTicket(token: string | undefined, key: string, now = Date.now()): AgentSearchTarget | undefined {
  if (!token) return;
  const value = tickets.get(token);
  if (!value) return;
  if (value.expires <= now) {
    tickets.delete(token);
    return;
  }
  if (key === value.key) return value.target;
}

interface ToolIdentity { id: string; result?: { id: string } }
export interface SearchRow {
  id: string;
  type: string;
  eventId?: string;
  result?: { id: string };
  items?: readonly ToolIdentity[];
  entries?: readonly ({ kind: "tool"; item: ToolIdentity } | { kind: "note" | "thinking"; id: string })[];
}

export function findMobileSearchRow(rows: readonly SearchRow[], eventId: string): number {
  const tool = (item: ToolIdentity) => item.id === eventId || item.result?.id === eventId;
  return rows.findIndex((row) => {
    if (row.type === "user") return (row.eventId ?? row.id) === eventId;
    if (row.type === "tool") return tool(row);
    if (row.type === "tools") return row.items?.some(tool) ||
      row.entries?.some((entry) => entry.kind === "tool" ? tool(entry.item) : entry.id === eventId);
    if (row.type === "pending" || row.type === "date_divider" || row.type === "end") return false;
    return row.id === eventId;
  });
}

interface TextLine { text: string; y: number; height: number }

/** Native platforms differ on retaining newline characters and trailing spaces in onTextLayout. */
export function mobileSearchLineCenter(text: string, lines: readonly TextLine[], start: number): number | undefined {
  let cursor = 0;
  for (const line of lines) {
    if (!line.text) continue;
    const at = text.indexOf(line.text, cursor);
    if (at < 0) return;
    cursor = at + line.text.length;
    if (start >= at && start < cursor) return line.y + line.height / 2;
    if (start < at) return;
  }
}

/** In an inverted FlashList, offsets count from the bottom; line centers count from the row top. */
export function mobileSearchOffset(
  layout: { y: number; height: number },
  firstItemOffset: number,
  viewport: number,
  lineCenter?: number,
): number {
  const center = lineCenter ?? Math.min(layout.height, viewport) / 2;
  return Math.max(0, layout.y + layout.height + firstItemOffset - center - viewport / 2);
}
