/**
 * First-run notes are a separate, device-only document. There is no save of
 * the transcript, drafts, keys, or generated text. Writes are serialized in
 * the client and, where available, across WebViews by the host lock.
 */
import { firstNoteIsSensitive, readFirstProfile, type FirstProfile } from "./firstMeetingNotes.ts";
import type { FirstWriteResult } from "./firstConversationPorts.ts";

export interface FirstNoteStorage {
  get(key: string): Promise<string | null> | string | null;
  put(key: string, value: string): Promise<void> | void;
  exclusive?<T>(key: string, work: () => Promise<T>): Promise<T>;
}

const writing = new Map<string, Promise<FirstWriteResult>>();

export function saveFirstProfile(
  db: FirstNoteStorage, key: string, current: () => boolean, next: FirstProfile, expected: number,
): Promise<FirstWriteResult> {
  async function compare(): Promise<FirstWriteResult> {
    if (!current()) return "unavailable";
    const stored = readFirstProfile(await db.get(key));
    if (!stored || !current()) return "unavailable";
    if (stored.revision !== expected || next.revision !== expected + 1) return "conflict";
    // Write only the canonical allow-listed fields. Do not pass transport
    // objects, extra properties, or a failed validation through to storage.
    const canonical = readFirstProfile(JSON.stringify(next));
    if (!canonical) return "unavailable";
    const value = JSON.stringify(canonical);
    await db.put(key, value);
    if (!current()) return "unavailable";
    const actual = await db.get(key);
    if (actual === value && current()) return "saved";
    return readFirstProfile(actual)?.revision === expected ? "unavailable" : "conflict";
  }
  const flush = async (): Promise<FirstWriteResult> => {
    try { return await (db.exclusive ? db.exclusive(key, compare) : compare()); }
    catch { return "unavailable"; }
  };
  const task = (writing.get(key) ?? Promise.resolve()).then(flush);
  writing.set(key, task);
  void task.finally(() => { if (writing.get(key) === task) writing.delete(key); });
  return task;
}

/** Only a fresh positive observation may appear in the first-use engine picker. */
export function firstEngineChoices<T extends { available: boolean; authRequired?: boolean; id: string; probeStatus?: string }>(rows: readonly T[]): T[] {
  return rows.filter(row => row.id.trim() && row.available && !row.authRequired &&
    (!row.probeStatus || row.probeStatus === "installed"));
}

/**
 * In-memory, single-use bridge for an explicitly requested connection.
 * No transcript, profile, or implicit resend. A later device cannot claim it.
 */
export class FirstDraftBridge {
  private handover?: { key: string; draft: string };

  deposit(key: string | null, draft: string) {
    this.handover = key && draft.trim() && !firstNoteIsSensitive(draft) ? { key, draft } : undefined;
  }

  peek(key: string) {
    return this.handover?.key === key ? this.handover.draft : "";
  }

  clear() { this.handover = undefined; }
}
