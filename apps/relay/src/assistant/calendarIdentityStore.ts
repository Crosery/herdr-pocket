import type { DatabaseSync } from "node:sqlite";
import type { WorkspaceDocument, WorkspaceTask } from "@herdr-pocket/protocol";
import type { Sealer } from "./configstore.ts";
import {
  createSpaceRenameIndex, recordSpaceIdentitySnapshot, stableSpaceKey,
  type CalendarScopeLiveAgent, type CalendarTaskBinding, type SpaceRenameEntry,
} from "./calendarCandidateScope.ts";

type StoredIdentity =
  | { kind: "space"; entry: SpaceRenameEntry }
  | { kind: "assignment"; entry: CalendarTaskBinding };

type ChangedDocument = WorkspaceDocument & { id: string };
type LiveIdentity = Pick<CalendarScopeLiveAgent, "key" | "deviceId" | "spaceId" | "tabId" | "sessionKey" | "isShell" | "exitedToShell">;

function assignmentFor(task: WorkspaceTask): CalendarTaskBinding | undefined {
  const snap = task.trace?.sessionSnapshot;
  const agentKey = task.assigneeAgentKey?.trim() || snap?.agentKey?.trim();
  if (!agentKey || task.status === "done") return;
  // Editing dates, notes or a title cannot silently transfer a prior assignment
  // to a different session. An actual redispatch or owner change can.
  return {
    taskId: task.id, agentKey, captured: false,
    assignment: JSON.stringify([task.createdAt, agentKey, task.dispatchedAt, snap?.agentKey, snap?.sessionKey]),
    deviceId: snap?.deviceId, sessionKey: snap?.sessionKey,
  };
}

function pin(binding: CalendarTaskBinding, agent?: LiveIdentity): CalendarTaskBinding {
  if (!agent || agent.isShell || agent.exitedToShell || binding.agentKey !== agent.key
    || (binding.deviceId && binding.deviceId !== agent.deviceId)
    || (binding.sessionKey && binding.sessionKey !== agent.sessionKey)) return binding;
  return {
    ...binding, deviceId: agent.deviceId, spaceId: agent.spaceId, tabId: agent.tabId,
    sessionKey: agent.sessionKey, captured: true,
  };
}

/**
 * Relay-only identity evidence, sealed with the workspace key and never projected
 * as task fields, messages or workspace versions. Persist stable space changes,
 * not heartbeats or transient legacy names. Explicit assignment pins share the
 * task's SQLite transaction, so rejected CAS writes cannot change them.
 */
export class CalendarIdentityStore {
  readonly index = createSpaceRenameIndex();
  private readonly db: DatabaseSync;
  private readonly sealer: Sealer;
  private readonly live = new Map<string, LiveIdentity>();
  private readonly waiting = new Map<string, Set<string>>();

  constructor(db: DatabaseSync, sealer: Sealer) {
    this.db = db;
    this.sealer = sealer;
    db.exec("CREATE TABLE IF NOT EXISTS assistant_calendar_identity (doc TEXT PRIMARY KEY, payload TEXT NOT NULL)");
    // A bad sidecar must not take down the workspace or turn unknown ownership
    // into permission to complete a task. Keep the original rows for recovery.
    try {
      for (const row of db.prepare("SELECT payload FROM assistant_calendar_identity").iterate()) {
        const data = sealer.open(JSON.parse(row.payload as string));
        if (!data) throw new Error("无法读取已加密的日历身份数据");
        const value = JSON.parse(data) as StoredIdentity;
        if (value.kind === "space") {
          const entry = value.entry;
          this.index.spacesByStableKey.set(stableSpaceKey(entry.deviceId,entry.spaceId), entry);
        } else if (value.kind === "assignment") {
          this.cache(value.entry.taskId, value.entry);
        }
      }
    } catch {
      this.index.unavailable = true;
    }
  }

  private save(id: string, value: StoredIdentity): void {
    const doc = this.sealer.hmacSha256(value.kind+":"+id);
    const payload = JSON.stringify(this.sealer.seal(JSON.stringify(value)));
    this.db.prepare("INSERT OR REPLACE INTO assistant_calendar_identity (doc,payload) VALUES (?,?)").run(doc,payload);
  }

  private cache(id: string, binding?: CalendarTaskBinding): void {
    const old = this.index.taskBindings.get(id);
    if (old) {
      const prior = this.waiting.get(old.agentKey);
      prior?.delete(id);
      if (!prior?.size) this.waiting.delete(old.agentKey);
    }
    if (!binding) {
      this.index.taskBindings.delete(id);
      return;
    }
    this.index.taskBindings.set(id,binding);
    if (!binding.captured) {
      const pending = this.waiting.get(binding.agentKey) ?? new Set<string>();
      pending.add(id);
      this.waiting.set(binding.agentKey,pending);
    }
  }

  /** Return an in-memory update to apply only after the caller's transaction commits. */
  stage(rows: readonly ChangedDocument[]): () => void {
    if (this.index.unavailable) return () => {};
    const updates = new Map<string, CalendarTaskBinding | undefined>();
    for (const row of rows) {
      if (row.kind !== "task") continue;
      const prior = updates.has(row.id) ? updates.get(row.id) : this.index.taskBindings.get(row.id);
      const next = row.value ? assignmentFor(row.value) : undefined;
      if (prior?.assignment === next?.assignment) continue;
      updates.set(row.id, next ? pin(next, this.live.get(next.agentKey)) : undefined);
    }
    for (const [id, entry] of updates) {
      if (entry) this.save(id,{kind:"assignment",entry});
      else this.db.prepare("DELETE FROM assistant_calendar_identity WHERE doc=?")
        .run(this.sealer.hmacSha256("assignment:"+id));
    }
    return () => { for (const [id, binding] of updates) this.cache(id,binding); };
  }

  disconnect(deviceId: string): void {
    for (const [key, agent] of this.live) {
      if (agent.deviceId === deviceId) this.live.delete(key);
    }
  }

  observe(agents: readonly CalendarScopeLiveAgent[], now: number, deviceId?: string): void {
    if (this.index.unavailable) return;
    const snapshot = deviceId ? agents.filter(a => a.deviceId === deviceId) : agents;
    if (deviceId) this.disconnect(deviceId);
    else this.live.clear();
    recordSpaceIdentitySnapshot(this.index, snapshot, now, entry => {
      this.save(stableSpaceKey(entry.deviceId,entry.spaceId),{kind:"space",entry});
    });
    for (const agent of snapshot) {
      const {key, deviceId:owner, spaceId, tabId, sessionKey, isShell, exitedToShell} = agent;
      this.live.set(key,{key,deviceId:owner,spaceId,tabId,sessionKey,isShell,exitedToShell});
      for (const id of this.waiting.get(agent.key) ?? []) {
        const owner = pin(this.index.taskBindings.get(id)!,agent);
        if (!owner.captured) continue;
        this.save(id,{kind:"assignment",entry:owner});
        this.cache(id,owner);
      }
    }
  }
}
