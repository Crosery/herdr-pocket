import { compareConvEvents } from "@herdr-pocket/protocol";
import { markdownTasks } from "./nativeTodo.ts";
import type { Agent, AgentProcessInfo, AgentTodoItem, AgentTodoList, ConvEvent } from "@herdr-pocket/protocol";
import type { ProcessInfo } from "./ports.ts";

// Bound per-agent snapshot size; never transmit arbitrary argv, environments or files.
const MAX_PROCESSES = 128,
  MAX_ITEMS = 96,
  MAX_TEXT = 512;
const obj = (v: unknown): Record<string, unknown> =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
const str = (v: unknown) => (typeof v === "string" ? v.trim().slice(0, MAX_TEXT) : "");
const taskId = (v: unknown) => (typeof v === "number" && Number.isSafeInteger(v) ? String(v) : str(v));
const status = (v: unknown): AgentTodoItem["status"] => {
  switch (str(v).toLowerCase().replace(/[ -]/g, "_")) {
    case "in_progress":
    case "active":
    case "running":
    case "doing":
      return "in_progress";
    case "completed":
    case "done":
    case "complete":
      return "completed";
    case "abandoned":
    case "cancelled":
    case "canceled":
    case "deleted":
      return "cancelled";
    default:
      return "pending";
  }
};
function item(v: unknown, index: number): AgentTodoItem | null {
  const row = obj(v),
    content = str(
      row.content ?? row.subject ?? row.step ?? row.description ?? row.text ?? row.title ?? row.task ?? row.name ?? v,
    );
  if (!content) return null;
  return {
    id: taskId(row.id ?? row.taskId) || String(index + 1),
    content,
    status: status(row.status ?? (row.completed === true ? "completed" : undefined)),
    ...(str(row.priority) ? { priority: str(row.priority) } : {}),
    ...(str(row.activeForm) ? { activeForm: str(row.activeForm) } : {}),
  };
}

export class TodoProjection {
  readonly session: string;
  readonly harness: string;
  list?: AgentTodoList;
  private last?: ConvEvent;
  private pendingCreates = new Map<string, AgentTodoItem>();
  constructor(session: string, harness: string) {
    this.session = session;
    this.harness = harness;
  }
  observe(ev: ConvEvent): boolean {
    if (ev.session !== this.session || ev.partial || ev.truncated) return false;
    const last = this.last;
    // File snapshots have no transcript cursor. Compare epoch timestamps only across those sources.
    if (last && (last.id === ev.id || (ev.pos && last.pos ? compareConvEvents(ev, last) < 0 : ev.ts < last.ts)))
      return false;
    let items: AgentTodoItem[], source: string;
    if (ev.kind === "tool_result") {
      const created = this.pendingCreates.get(ev.call_id);
      if (!created) return false;
      this.pendingCreates.delete(ev.call_id);
      const id = /(?:Task\s*#|["'](?:id|taskId)["']\s*:\s*["']?)([\w-]+)/i.exec(ev.output)?.[1];
      if (ev.is_error || !id) return false;
      source = "TaskCreate";
      items = [...(this.list?.items ?? []).filter((t) => t.id !== id), { ...created, id }];
    } else if (ev.kind === "tool_call") {
      source = ev.name;
      const name = source.toLowerCase().split(/[.:/]/).pop()?.replace(/_/g, "");
      let input = ev.input;
      if (typeof input === "string") {
        try {
          input = JSON.parse(input);
        } catch {
          return false;
        }
      }
      const v = obj(input);
      if (name === "taskcreate" || name === "taskupdate") {
        const id = taskId(v.taskId ?? v.id),
          prev = this.list?.items.find((t) => t.id === id);
        const next = item({ ...prev, ...v, id, content: v.content ?? v.subject ?? prev?.content }, 0);
        if (!next) return false;
        if (!id) {
          if (name !== "taskcreate") return false;
          if (this.pendingCreates.size >= MAX_ITEMS)
            this.pendingCreates.delete(this.pendingCreates.keys().next().value!);
          this.pendingCreates.set(ev.call_id, next);
          return false;
        }
        items = [...(this.list?.items ?? []).filter((t) => t.id !== id), next];
      } else {
        if (
          !["todowrite", "writetodos", "updateplan", "planupdate", "updatesteps", "updatetodolist"].includes(name ?? "")
        )
          return false;
        let rows = v.todos ?? v.plan ?? v.steps ?? v.items;
        if (typeof rows === "string") {
          const text = rows.trim();
          if (text.startsWith("[")) {
            try {
              rows = JSON.parse(text);
            } catch {
              return false;
            }
          } else {
            const checks = markdownTasks(text);
            if (!checks.length) return false;
            rows = checks;
          }
        }
        if (!Array.isArray(rows)) return false;
        items = rows
          .slice(0, MAX_ITEMS)
          .map(item)
          .filter((t) => t !== null);
        if (rows.length && !items.length) return false;
      }
    } else return false;
    items = items.slice(0, MAX_ITEMS);
    this.last = ev.kind === "tool_call" ? { ...ev, input: null } : { ...ev, output: "" };
    const summary = { total: items.length, completed: 0, inProgress: 0, pending: 0 };
    for (const t of items)
      if (t.status !== "cancelled") summary[t.status === "in_progress" ? "inProgress" : t.status]++;
    this.list = { items, source, harness: this.harness, updatedAt: ev.ts, summary };
    return true;
  }
}

/** Multi-source traversal. Each foreground root owns its descendants up to the next agent root. */
export function buildProcessTrees(agents: readonly Agent[], rows: ReadonlyMap<number, ProcessInfo>) {
  const roots = new Set(agents.map((a) => a.programPid).filter((p): p is number => !!p && p > 1));
  const duplicates = new Set<number>(),
    unique = new Set<number>();
  for (const a of agents) {
    if (a.programPid) {
      if (unique.has(a.programPid)) duplicates.add(a.programPid);
      unique.add(a.programPid);
    }
  }
  const children = new Map<number, number[]>();
  for (const [pid, p] of rows) {
    if (!roots.has(pid)) {
      const kids = children.get(p.ppid);
      if (kids) kids.push(pid);
      else children.set(p.ppid, [pid]);
    }
  }
  const out = new Map<string, AgentProcessInfo[]>();
  for (const a of agents) {
    if (a.isShell || a.exitedToShell || !a.programPid || duplicates.has(a.programPid) || !roots.has(a.programPid))
      continue;
    const queue = [a.programPid],
      seen = new Set<number>(),
      list: AgentProcessInfo[] = [];
    for (let i = 0; i < queue.length && list.length < MAX_PROCESSES; i++) {
      const pid = queue[i]!,
        row = rows.get(pid);
      if (!row || seen.has(pid)) continue;
      seen.add(pid);
      list.push({
        pid,
        ppid: row.ppid,
        name: row.name,
        command: row.commPath || row.name,
        ...(row.etimeSeconds !== undefined ? { elapsedSec: row.etimeSeconds } : {}),
      });
      for (const child of children.get(pid) ?? []) {
        if (queue.length >= MAX_PROCESSES) break;
        queue.push(child);
      }
    }
    out.set(a.key, list);
  }
  return out;
}

// Keep detailed snapshots a small fraction of the 28 MiB relay frame budget. When the budget
// runs out a cheap revision still tells the focused client to refresh just that agent via RPC.
const INLINE_RUNTIME_BUDGET = 1024 * 1024;
export class RuntimeSnapshotBudget {
  private cache = new Map<
    string,
    {
      processes: AgentProcessInfo[];
      todo?: AgentTodoList;
      runtime: { processes: AgentProcessInfo[]; todoList?: AgentTodoList };
      wire: string;
      bytes: number;
      revision: number;
    }
  >();
  private revision = 0;
  apply(
    agents: Agent[],
    view: (a: Agent) => { processes: AgentProcessInfo[]; todoList?: AgentTodoList },
    budget = INLINE_RUNTIME_BUDGET,
  ) {
    const keys = new Set(agents.map((a) => a.key));
    for (const key of this.cache.keys()) if (!keys.has(key)) this.cache.delete(key);
    for (const a of agents) {
      const cur = view(a);
      if (!cur.processes.length && !cur.todoList) {
        this.cache.delete(a.key);
        continue;
      }
      let cached = this.cache.get(a.key);
      if (!cached || cached.processes !== cur.processes || cached.todo !== cur.todoList) {
        // A ticking elapsed-time counter alone does not justify a fleet-wide broadcast.
        const runtime = { ...cur, processes: cur.processes.map(({ elapsedSec: _, ...p }) => p) };
        const wire = JSON.stringify(runtime);
        cached = {
          processes: cur.processes,
          todo: cur.todoList,
          runtime,
          wire,
          bytes: Buffer.byteLength(wire),
          revision: cached?.wire === wire ? cached.revision : ++this.revision,
        };
        this.cache.set(a.key, cached);
      }
      a.runtimeRevision = cached.revision;
      if (cached.bytes <= budget) {
        a.runtime = cached.runtime;
        budget -= cached.bytes;
      }
    }
  }
}
