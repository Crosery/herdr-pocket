/** One ledger per logical thread/binding. Discard it when the recipient rotates. */
export interface FetchTicket {
  readonly seq: number;
  readonly requestedAt: number;
}

export interface LedgerMessage {
  id: string;
  optimisticId?: string | null;
  lastLiveWriteAt?: number;
}

export interface ChatLedger {
  readonly liveWrites: Map<string, { at: number; seq: number }>;
  readonly tombstones: Set<string>;
  readonly sendIds: Map<string, string>;
  readonly tickets: WeakSet<FetchTicket>;
  seq: number;
  lastFetchSeq: number;
  appliedSeq: number;
}

export function createChatLedger(): ChatLedger {
  return {
    liveWrites: new Map(), tombstones: new Set(), sendIds: new Map(), tickets: new WeakSet(),
    seq: 0, lastFetchSeq: 0, appliedSeq: 0,
  };
}

export function createFetchTicket(ledger: ChatLedger, requestedAt = Date.now()): FetchTicket {
  const ticket = Object.freeze({ seq: ++ledger.seq, requestedAt });
  ledger.lastFetchSeq = ticket.seq;
  ledger.tickets.add(ticket);
  return ticket;
}

export function resolveMessageSendKey(msg: LedgerMessage): string {
  return msg.optimisticId ?? msg.id;
}

/** Reserve raw ids first so an actual id that ends in a suffix can never
 * collide with a duplicate. The first occurrence keeps its logical send key. */
export function buildUniqueRowKeys(msgs: readonly LedgerMessage[]): string[] {
  const bases = msgs.map(resolveMessageSendKey);
  const reserved = new Set(bases);
  const occurrences = new Map<string, number>();
  return bases.map(base => {
    let index = occurrences.get(base) ?? 0;
    if (!index) {
      occurrences.set(base, 1);
      return base;
    }
    let key: string;
    do key = `${base}#${index++}`; while (reserved.has(key));
    occurrences.set(base, index);
    reserved.add(key);
    return key;
  });
}

function aliases(message: string | LedgerMessage): string[] {
  if (typeof message === "string") return [message];
  const key = resolveMessageSendKey(message);
  return key === message.id ? [key] : [key, message.id];
}

function bindIds(ledger: ChatLedger, message: LedgerMessage | string): void {
  if (typeof message === "string" || message.optimisticId == null) return;
  const send = message.optimisticId;
  ledger.sendIds.set(message.id, send);
  if (ledger.tombstones.has(message.id) || ledger.tombstones.has(send)) {
    ledger.tombstones.add(message.id);
    ledger.tombstones.add(send);
  }
}

function keysFor(ledger: ChatLedger, message: LedgerMessage | string) {
  const keys = aliases(message);
  const send = ledger.sendIds.get(typeof message === "string" ? message : message.id);
  if (send != null && !keys.includes(send)) keys.push(send);
  return keys;
}

export function markLiveWrite(ledger: ChatLedger, message: LedgerMessage | string, at = Date.now()): void {
  bindIds(ledger, message);
  const write = { at, seq: ++ledger.seq };
  for (const key of keysFor(ledger, message)) ledger.liveWrites.set(key, write);
}

/** A deletion is terminal for this generation, including both ids of an acknowledged send. */
export function addTombstone(ledger: ChatLedger, message: LedgerMessage | string): void {
  bindIds(ledger, message);
  for (const id of keysFor(ledger, message)) {
    ledger.tombstones.add(id);
    ledger.liveWrites.delete(id);
  }
}

export type SnapshotApplication = "reconcile" | "block" | "cache-metadata";

export function decideSnapshotApplication(ledger: ChatLedger, ticket: FetchTicket): SnapshotApplication {
  if (!ledger.tickets.has(ticket) || ticket.seq <= ledger.appliedSeq) return "block";
  return ticket.seq === ledger.lastFetchSeq ? "reconcile" : "cache-metadata";
}

function removed(ledger: ChatLedger, m: LedgerMessage) {
  return keysFor(ledger, m).some(k => ledger.tombstones.has(k));
}

function writeFence(ledger: ChatLedger, ticket: FetchTicket, m: LedgerMessage) {
  let known = m.lastLiveWriteAt !== undefined;
  if (known && !(m.lastLiveWriteAt! <= ticket.requestedAt)) return "newer";
  for (const key of keysFor(ledger, m)) {
    const write = ledger.liveWrites.get(key);
    if (!write) continue;
    known = true;
    // Sequence fences same-tick updates, clock rollback, and out-of-order callbacks.
    if (write.seq > ticket.seq || !(write.at <= ticket.requestedAt)) return "newer";
  }
  return known ? "covered" : "unknown";
}

/** Detect a loss without action timestamps or a freshness window. */
export function findIllegitimatelyLostMessages<T extends LedgerMessage>(
  ledger: ChatLedger, ticket: FetchTicket, before: readonly T[], after: readonly T[],
): T[] {
  const present = new Set(after.flatMap(m => keysFor(ledger, m)));
  return before.filter(m => !removed(ledger, m) && !keysFor(ledger, m).some(key => present.has(key)) &&
    (ticket.seq !== ledger.lastFetchSeq || !ledger.tickets.has(ticket) || writeFence(ledger, ticket, m) !== "covered"));
}

/** Only an authoritative full snapshot may prune rows known to predate its
 * request. A page, stale response, or missing timestamp is merge-only. */
export function reconcileThreadSnapshot<T extends LedgerMessage>(
  ledger: ChatLedger, ticket: FetchTicket, current: readonly T[], incoming: readonly T[],
  options: { partial?: boolean } = {},
): T[] {
  for (const row of current) bindIds(ledger, row);
  const visible = current.filter(m => !removed(ledger, m));
  if (decideSnapshotApplication(ledger, ticket) !== "reconcile") return visible;
  ledger.appliedSeq = ticket.seq;

  const existing = new Map<string, T>();
  for (const m of visible) for (const key of keysFor(ledger, m)) existing.set(key, m);
  const seen = new Set<string>();
  const next: T[] = [];
  const append = (m: T, keys = aliases(m)) => {
    if (keys.some(key => seen.has(key))) return;
    for (const key of keys) seen.add(key);
    next.push(m);
  };

  for (const row of incoming) {
    bindIds(ledger, row);
    if (removed(ledger, row)) continue;
    const send = ledger.sendIds.get(row.id);
    const remote = send == null || row.optimisticId != null ? row : { ...row, optimisticId: send };
    const keys = keysFor(ledger, remote);
    const local = existing.get(keys[0]!) ?? existing.get(remote.id);
    if (!local) {
      append(remote);
      continue;
    }
    const stable = resolveMessageSendKey(local);
    const preserveLive = writeFence(ledger, ticket, local) === "newer";
    // Even when the newer body wins, bind the acknowledged server id to the
    // optimistic row. Later snapshots may omit the client-side identifier.
    const chosen = preserveLive ? local : remote;
    const id = local.optimisticId != null && remote.id === stable ? local.id : remote.id;
    const optimisticId = local.optimisticId ?? remote.optimisticId;
    const merged = chosen.id === id && chosen.optimisticId === optimisticId
      ? chosen : { ...chosen, id, ...(optimisticId != null ? { optimisticId } : {}) };
    append(merged, [...keys, ...aliases(local)]);
  }
  for (const local of visible) {
    if (!removed(ledger, local) && (options.partial || writeFence(ledger, ticket, local) !== "covered")) append(local);
  }
  return next;
}

type AssistantEvent = {
  id: string;
  kind?: string;
  role?: string;
  session?: string;
  threadId?: string;
  turnId?: string;
  pos?: string | number;
  partial?: boolean;
  text?: string;
};
function assistant(event: AssistantEvent): boolean {
  return event.kind === "assistant_message" || (event.kind == null && event.role === "assistant");
}

/** Never collapse two distinct finalized answers. A partial and its adjacent
 * completion may have different transport ids but must share causal context. */
export function dedupeAdjacentAssistantEvents<T extends AssistantEvent>(events: readonly T[]): T[] {
  const out: T[] = [];
  for (const event of events) {
    const prev = out.at(-1);
    if (prev && assistant(prev) && assistant(event) && prev.session === event.session &&
      prev.threadId === event.threadId && prev.turnId === event.turnId) {
      const same = prev.id === event.id || (prev.pos != null && prev.pos === event.pos);
      const progressive = (partial: T, final: T) => Boolean(partial.text && final.text?.startsWith(partial.text));
      if (prev.partial && (same || progressive(prev, event))) {
        out[out.length - 1] = event;
        continue;
      }
      if (!prev.partial && event.partial && (same || progressive(event, prev))) continue;
      if (!prev.partial && !event.partial && prev.id === event.id) {
        out[out.length - 1] = event;
        continue;
      }
    }
    out.push(event);
  }
  return out;
}

export function isResetSyncReason(reason: unknown): reason is "clear" | "reset" {
  return reason === "clear" || reason === "reset";
}
