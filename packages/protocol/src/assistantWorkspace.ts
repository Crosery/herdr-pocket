/** Shared by a relay's authenticated viewers. Hosts do not receive this data. */
export const WORKSPACE_PATH = "/v1/assistant/workspace";
// Keep a single mutation and each response page bounded on slow viewer links.
export const WORKSPACE_LIMITS = { bytes: 512 * 1024, pageRows: 64, pageBytes: 1024 * 1024, messages: 2048 } as const;
export type TaskStatus = "todo" | "doing" | "review" | "done";
export type TaskPriority = "p0" | "p1" | "p2";
export type TaskSource = "manual" | "assistant" | "hrp" | "upstream";
export type UpstreamFeedKind = "github-issues" | "github-releases" | "rss";
export interface TaskSessionSnapshot {
  agentKey: string;
  title: string;
  sessionKey?: string;
  harness?: string;
  deviceId?: string;
  deviceName?: string;
  spaceName?: string;
  capturedAt: number;
}
export interface TaskTraceMessage {
  id: string;
  role: "user" | "assistant" | "hrp" | "result";
  text: string;
  ts: number;
}
export interface TaskExecutionTrace {
  sessionSnapshot?: TaskSessionSnapshot;
  messages: TaskTraceMessage[];
  executionResult?: string;
}
/** Validated wall-clock time or range on a calendar day (`HH:MM` or `HH:MM-HH:MM`). */
export const TASK_SCHEDULED_TIME_RE = /^(?:[01]\d|2[0-3]):[0-5]\d(?:-(?:[01]\d|2[0-3]):[0-5]\d)?$/;

export interface WorkspaceTask {
  id: string;
  title: string;
  goal?: string;
  notes?: string;
  dateKey: string;
  /** Optional scheduled time or window on `dateKey`, e.g. `"09:30"` or `"14:00-15:00"`. */
  scheduledTime?: string;
  /** Optional explicit trigger instant (epoch ms) for waking Xiaoyang proactively. */
  triggerAt?: number;
  /** When true, arriving at `triggerAt` (or `dateKey` + `scheduledTime`) wakes Xiaoyang to inspect, analyze and reply. */
  triggerAssistant?: boolean;
  /** Deterministic idempotency watermark recorded by Relay when this scheduled trigger fired. */
  lastTriggeredAt?: number;
  status: TaskStatus;
  priority: TaskPriority;
  assigneeAgentKey?: string;
  assigneeLabel?: string;
  spaceKey?: string;
  source: TaskSource;
  sourceRef?: string;
  sourceUrl?: string;
  dispatchedAt?: number;
  trace?: TaskExecutionTrace;
  createdAt: number;
  updatedAt: number;
}
export type AssistantSourceKind = "pocket" | "qq" | "webhook" | "custom" | "github" | "rss";
export interface AssistantSourceItem {
  id: string;
  kind: AssistantSourceKind;
  name: string;
  target: string;
  enabled: boolean;
  linkedFeedId?: string;
  feedKind?: UpstreamFeedKind;
  description?: string;
  createdAt: number;
}
export type WorkspaceDocument = { kind: "task"; value: WorkspaceTask | null } | { kind: "source"; value: AssistantSourceItem | null };
export type WorkspaceWrite = WorkspaceDocument & { id: string; base: number; mutation: string };
export type WorkspaceRow = WorkspaceDocument & { id: string; version: number; savedAt: number; mutation: string };
export interface WorkspacePage { rows: WorkspaceRow[]; more: boolean }
/** A conflict includes the winning row so a client can keep its draft for explicit resolution. */
export type WorkspaceReceipt = { saved: true; row: WorkspaceRow } | { saved: false; row: WorkspaceRow | null };
export type WorkspaceApi = { read(after: number): Promise<WorkspacePage>; write(change: WorkspaceWrite): Promise<WorkspaceReceipt> };

/** In-memory relay for demo and isolated clients. Use the same version and deletion semantics. */
export function createDemoWorkspace(initial: LocalEntry[] = []) {
  const docs = new Map<string, WorkspaceRow>();
  let version = 0;
  for (const entry of initial) {
    if (entry.dirty || !entry.savedAt) continue;
    version = Math.max(version, entry.version);
    docs.set(`${entry.kind}:${entry.id}`, entry as WorkspaceRow);
  }
  return {
    read(after: number): WorkspacePage {
      const rows = [...docs.values()].filter(r => r.version > after).sort((a,b) => a.version - b.version);
      return { rows: rows.slice(0, WORKSPACE_LIMITS.pageRows), more: rows.length > WORKSPACE_LIMITS.pageRows };
    },
    write(change: WorkspaceWrite): WorkspaceReceipt {
      const key = `${change.kind}:${change.id}`;
      const prev = docs.get(key);
      if (prev?.mutation === change.mutation && JSON.stringify(prev.value) === JSON.stringify(change.value)) return { saved: true, row: prev };
      if ((prev?.version ?? 0) !== change.base) return { saved: false, row: prev ?? null };
      const { base: _base, ...doc } = change;
      const row = { ...doc, version: ++version, savedAt: Date.now() };
      docs.set(key, row);
      return { saved: true, row };
    },
  };
}

type LocalEntry = WorkspaceDocument & {
  id: string;
  version: number;
  savedAt?: number;
  dirty?: string;
  /** Last in-flight mutation, so a lost acknowledgement cannot conflict with a newer local edit. */
  sent?: string;
  conflict?: WorkspaceRow;
};
export interface WorkspaceState { cursor: number; entries: Record<string, LocalEntry> }

function validRow(row: WorkspaceRow): boolean {
  return !!row && (row.kind === "source" || row.kind === "task") && typeof row.id === "string" && !!row.id &&
    (row.value === null || row.value?.id === row.id) && typeof row.mutation === "string" && !!row.mutation &&
    Number.isSafeInteger(row.version) && row.version > 0 && Number.isSafeInteger(row.savedAt) && row.savedAt > 0;
}

/** One instance per viewer/server pair. Ordering uses SQLite versions, never a device clock. */
export class WorkspaceReplica {
  readonly entries: WorkspaceState["entries"];
  cursor: number;
  private readonly nextId: () => string;
  private active?: Promise<void>;

  constructor(state?: WorkspaceState, nextId = () => globalThis.crypto.randomUUID() as string) {
    this.entries = Object.assign(Object.create(null), state?.entries);
    this.cursor = state?.cursor ?? 0;
    this.nextId = nextId;
  }
  exportState(): WorkspaceState { return { entries: this.entries, cursor: this.cursor }; }
  get pending() { return Object.values(this.entries).filter(e => e.dirty).length; }
  get conflicts() { return Object.values(this.entries).filter(e => e.conflict).length; }

  edit(id: string, doc: WorkspaceDocument) {
    const key = `${doc.kind}:${id}`;
    const prev = this.entries[key];
    if (doc.value && doc.value.id !== id) throw Error("记录 ID 不一致");
    if (prev && JSON.stringify(prev.value) === JSON.stringify(doc.value)) return;
    this.entries[key] = { ...doc, id, version: prev?.version ?? 0, dirty: this.nextId(), sent: prev?.sent, conflict: prev?.conflict };
  }
  resolve(key: string, choice: "remote" | "local") {
    const entry = this.entries[key];
    if (!entry?.conflict) return;
    const remote = entry.conflict;
    if (choice === "remote") this.entries[key] = remote;
    else this.entries[key] = { ...entry, version: remote.version, conflict: undefined, dirty: this.nextId(), sent: undefined };
  }
  private receive(row: WorkspaceRow) {
    if (!validRow(row)) throw Error("无效同步回执");
    const key = `${row.kind}:${row.id}`;
    const local = this.entries[key];
    if (local && row.version <= (local.conflict?.version ?? local.version)) return;
    if (!local?.dirty || (row.mutation === local.dirty && JSON.stringify(row.value) === JSON.stringify(local.value))) {
      this.entries[key] = row;
    } else if (row.mutation === local.sent && row.mutation !== local.dirty) {
      this.entries[key] = { ...local, version: row.version, sent: undefined };
    } else {
      this.entries[key] = { ...local, conflict: row };
    }
  }
  /** Demo writes are acknowledged by the in-memory relay immediately. */
  commitDemo(demo: ReturnType<typeof createDemoWorkspace>) {
    for (const e of Object.values(this.entries)) {
      if (!e.dirty || e.conflict) continue;
      const { kind, id, value, dirty, version } = e;
      const result = demo.write({ kind, id, value, mutation: dirty, base: version } as WorkspaceWrite);
      if (result.row) this.receive(result.row);
    }
  }
  sync(api: WorkspaceApi, checkpoint: () => void = () => {}): Promise<void> {
    if (!this.active) this.active = this.exchange(api, checkpoint).finally(() => { this.active = undefined; });
    return this.active;
  }
  private async exchange(api: WorkspaceApi, checkpoint: () => void) {
    for (;;) {
      const page = await api.read(this.cursor);
      if (!Array.isArray(page?.rows) || typeof page.more !== "boolean" || (page.more && !page.rows.length)) throw Error("无效同步列表");
      for (const row of page.rows) {
        if (!validRow(row) || row.version <= this.cursor) throw Error("无效同步版本");
        this.receive(row);
        this.cursor = row.version;
      }
      if (page.rows.length) checkpoint();
      if (!page.more) break;
    }
    // Limit concurrent uploads per device. Snapshot work once so a constantly edited card
    // cannot starve others or spin on an unconfirmed write in the same exchange.
    const batch = Object.values(this.entries).filter(e => e.dirty && !e.conflict);
    const writers = 4;
    let index = 0;
    let failure: unknown;
    const sendNext = async () => {
      while (index < batch.length) {
        const e = batch[index++]!;
        const key = `${e.kind}:${e.id}`;
        if (!e.dirty || e !== this.entries[key]) continue;
        const { kind, id, value, dirty, version } = e;
        e.sent = dirty;
        try {
          const reply = await api.write({ kind, id, value, mutation: dirty, base: version } as WorkspaceWrite);
          const row = reply?.row;
          if (!row || !validRow(row) || row.kind !== kind || row.id !== id || typeof reply.saved !== "boolean" ||
              (reply.saved && (row.mutation !== dirty || JSON.stringify(value) !== JSON.stringify(row.value) || row.version <= version))) {
            throw Error("未收到有效的同步回执");
          }
          this.receive(row);
        } catch (err) { failure ??= err; }
      }
    };
    await Promise.all(Array.from({ length: Math.min(batch.length, writers) }, sendNext));
    if (batch.length) checkpoint();
    if (failure) throw failure;
  }
}
