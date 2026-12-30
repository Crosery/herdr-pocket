import { rewindOwner, type Agent } from "@herdr-pocket/protocol";
import { captureReadingAnchor, type ReadingAnchor } from "./chatLayoutTelemetry";

// Reading positions live for this renderer only. No DOM, text, credentials or history in the LRU.
const RECENT_READERS = 96;
const VISIBLE_NEIGHBORS = 4;
interface Point { id: string; y: number }
interface Bookmark { points: readonly Point[]; unread: number; tail: string | null }
const recent = new Map<string, Bookmark>();

/** An unbound/transitioning panel is not entitled to another instance's last reading position. */
export function chatReadingOwner(
  server: string | null | undefined, viewer: string | null | undefined,
  agent: Parameters<typeof rewindOwner>[0], loadedSession: Agent["sessionKey"] | null, sub?: string,
): string | null {
  if (!server || !viewer || !agent.key || !agent.deviceId || !agent.sessionKey || agent.sessionKey !== loadedSession ||
      agent.isShell || agent.exitedToShell) return null;
  return JSON.stringify([server, viewer, rewindOwner(agent), sub ?? null]);
}

function eventId(row: HTMLElement): string | undefined {
  return row.dataset.turnRowId || row.dataset.eventId;
}

function firstVisible(rows: HTMLCollection, top: number) {
  let lo = 0, hi = rows.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (rows[mid]!.getBoundingClientRect().bottom <= top) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function anchor(row: Element, viewportTop: number, capturedScrollTop: number, remainder = 0): ReadingAnchor {
  return { row, viewportTop, capturedScrollTop, contentTop: viewportTop + capturedScrollTop, remainder };
}

function selectedRow(column: HTMLElement): HTMLElement | null {
  const selection = column.ownerDocument?.getSelection();
  if (!selection || selection.isCollapsed) return null;
  let node = selection.anchorNode;
  while (node && node.parentNode !== column) node = node.parentNode;
  return node?.nodeType === 1 ? node as HTMLElement : null;
}

/** One reader per mounted panel. Only immutable coordinates are shared across unmounts:
 * two visible split panes continue to track their own DOM and offsets independently. */
export class ChatReadingSession {
  private readonly owner: string | null;
  private place?: Bookmark;
  private tail: string | null;
  private unread: number;
  private missingAt?: string;

  constructor(owner: string | null) {
    this.owner = owner;
    this.place = owner ? recent.get(owner) : undefined;
    this.tail = this.place?.tail ?? null;
    this.unread = this.place?.unread ?? 0;
  }

  get windowTarget(): string | undefined { return this.place?.points[0]?.id; }

  get unreadCount() { return this.unread; }
  get awaitingOlder() { return this.missingAt !== undefined; }

  /** Only consult folded history on entry, a projection change, or a newly available older page.
   * The common scroll/stream paths only compare the head id; there are no automatic RPCs. */
  plan(rows: readonly { id: string; kind: string }[], entering: boolean) {
    if (!this.place || (!entering && !this.awaitingOlder)) return;
    const head = rows[0]?.id ?? "";
    if (!entering && this.missingAt === head) return;
    const points = this.place.points;
    let best = points.length;
    let first: string | undefined;
    for (const row of rows) {
      if (row.kind === "turn_end") continue;
      first ??= row.id;
      const i = points.findIndex(p => p.id === row.id);
      if (i >= 0 && i < best) best = i;
      if (best === 0) break;
    }
    return { target: points[best]?.id ?? first, missing: best === points.length, head };
  }

  /** Preserve the real bookmark and unread count until more history arrives or the reader moves. */
  defer(head: string) { this.missingAt = head; }
  moved() {
    if (!this.awaitingOlder) return;
    this.missingAt = undefined;
    if (this.owner && recent.get(this.owner) === this.place) recent.delete(this.owner);
    this.place = undefined;
  }

  private save(points: readonly Point[]) {
    this.place = { points, unread: this.unread, tail: this.tail };
    if (!this.owner) return;
    recent.delete(this.owner);
    recent.set(this.owner, this.place);
    if (recent.size > RECENT_READERS) recent.delete(recent.keys().next().value!);
  }

  forget() {
    if (this.owner && recent.get(this.owner) === this.place) recent.delete(this.owner);
    this.place = undefined;
    this.missingAt = undefined;
    this.unread = 0;
    this.tail = null;
  }

  /** Count delivery changes, not a tool grouping's new synthetic row id. */
  observeTail(tail: string, pinned: boolean): number {
    if (pinned) this.forget();
    else if (this.tail && this.tail !== tail) this.unread = Math.min(99, this.unread + 1);
    const changed = this.tail !== tail;
    this.tail = tail;
    if (changed && this.place) this.save(this.place.points);
    return this.unread;
  }

  /** O(log mounted rows) layout reads + a fixed number of visible neighbours. */
  capture(el: HTMLElement, column: HTMLElement, previous?: ReadingAnchor | null): ReadingAnchor | null {
    const top = el.getBoundingClientRect().top;
    const height = el.clientHeight;
    if (height <= 0) return null;
    const rows = column.children;
    const first = firstVisible(rows, top);
    let chosen: Element | undefined;
    const points: Point[] = [];
    const remember = (row: HTMLElement) => {
      const id = eventId(row);
      if (!id || points.some(p => p.id === id)) return true;
      const rect = row.getBoundingClientRect();
      if (rect.top >= top + height) return false;
      if (rect.bottom <= top) return true;
      chosen ??= row;
      points.push({ id, y: rect.top - top });
      return true;
    };
    const selected = selectedRow(column);
    if (selected) remember(selected);
    for (let i = first; i < Math.min(rows.length, first + 10) && points.length < VISIBLE_NEIGHBORS; i++) {
      if (!remember(rows[i] as HTMLElement)) break;
    }
    // Shell/output-only panels can keep their live DOM anchor but cannot publish an event id.
    if (!chosen) return captureReadingAnchor(el, column, previous);
    if (!this.awaitingOlder) this.save(points);
    return anchor(chosen, points[0]!.y, el.scrollTop, previous && column.contains(previous.row) ? previous.remainder : 0);
  }

  /** Only for a remount or a lost DOM node. Never re-use a stale numeric scrollTop for unrelated
   * events. If the current row was folded away, prefer its next surviving visible neighbour. */
  restore(el: HTMLElement, column: HTMLElement, previous?: ReadingAnchor | null): ReadingAnchor | null {
    const points = this.place?.points;
    if (!points?.length || el.clientHeight <= 0) return null;
    let best = points.length;
    let found: HTMLElement | undefined;
    for (let i = 0; i < column.children.length && best > 0; i++) {
      const row = column.children[i] as HTMLElement;
      const id = eventId(row);
      if (!id) continue;
      const index = points.findIndex(p => p.id === id);
      if (index >= 0 && index < best) { best = index; found = row; }
    }
    if (!found) return null;
    this.missingAt = undefined;
    const max = Math.max(0, el.scrollHeight - el.clientHeight);
    const before = el.scrollTop;
    const clamped = previous && previous.capturedScrollTop > max && before >= max - 1.5;
    const concurrent = previous && !clamped ? before - previous.capturedScrollTop : 0;
    const currentY = found.getBoundingClientRect().top - el.getBoundingClientRect().top;
    const desiredY = Math.min(points[best]!.y, Math.max(0, el.clientHeight - 24));
    const target = Math.max(0, Math.min(max, before + currentY - desiredY + concurrent));
    if (Math.abs(target - before) > 0.5) el.scrollTop = Math.round(target);
    const actualY = currentY + before - el.scrollTop;
    if (best > 0 || Math.abs(actualY - points[best]!.y) > 0.5) {
      this.save([{ ...points[best]!, y: actualY }, ...points.slice(best + 1)]);
    }
    return anchor(found, actualY, el.scrollTop);
  }
}
