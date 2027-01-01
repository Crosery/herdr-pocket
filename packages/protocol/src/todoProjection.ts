import { compareConvEvents } from "./eventOrder.ts";
import type { AgentTodoItem, AgentTodoList } from "./agentIdentity.ts";
import type { ConvEvent } from "./eventOrder.ts";

/** Maximum todo items retained in hostd wire snapshots (`TodoProjection` default). */
export const TODO_PROJECTION_MAX_ITEMS = 96;
/** Maximum todo items retained in client-side transcript fallback extraction. */
export const TODO_FALLBACK_MAX_ITEMS = 200;

const TODO_TEXT_MAX_CHARS = 512;
const MAX_JSON_UNWRAP_DEPTH = 3;

const MARKDOWN_CHECKLIST_RE = /^\s*(?:[-*+]|\d+[.)])\s+\[([ xX/~>!_-]?)\]\s+(.+?)\s*$/;
const TASK_RESULT_PRIMARY_ID_RE = /(?:Task\s*#|["'](?:id|taskId)["']\s*:\s*["']?)([\w-]+)/i;
const TASK_RESULT_FALLBACK_ID_RE = /(?:task\s*#?|#)(\d+)\b/i;

const SNAPSHOT_TOOL_NAMES = new Set([
  "todowrite",
  "writetodos",
  "updateplan",
  "planupdate",
  "updatesteps",
  "updatetodolist",
]);

function obj(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function str(v: unknown): string {
  return typeof v === "string" ? v.trim().slice(0, TODO_TEXT_MAX_CHARS) : "";
}

function taskId(v: unknown): string {
  if (typeof v === "number" && Number.isSafeInteger(v)) return String(v);
  return str(v);
}

/** True when `harness` identifies Antigravity (`antigravity` / `agy`), whose `update_steps` is per-turn. */
export function isAntigravityHarness(harness: string | undefined | null): boolean {
  if (typeof harness !== "string") return false;
  const norm = harness.trim().toLowerCase();
  return norm === "antigravity" || norm === "agy" || norm === "antigravity-cli" || norm === "antigravity cli";
}

function isAntigravityTurnBoundaryEvent(ev: ConvEvent): boolean {
  if (ev.kind === "user_message") return true;
  if (ev.kind === "system") {
    const sub = ev.subtype?.trim().toLowerCase();
    return sub === "compact" || sub === "compact_boundary" || sub === "checkpoint";
  }
  return false;
}

/** Parses Markdown checklist items (`- [x]`, `- [/]`, `- [-]`, `- [ ]`, `4. [!]`). */
export function markdownTasks(
  markdown: string,
): Array<{ content: string; status: AgentTodoItem["status"] }> {
  const out: Array<{ content: string; status: AgentTodoItem["status"] }> = [];
  for (const line of markdown.split(/\r?\n/)) {
    const m = MARKDOWN_CHECKLIST_RE.exec(line);
    if (!m) continue;
    const marker = (m[1] ?? "").trim().toLowerCase();
    const content = (m[2] ?? "").trim();
    if (!content) continue;
    let status: AgentTodoItem["status"] = "pending";
    if (marker === "x") status = "completed";
    else if (marker === "-" || marker === "~" || marker === ">" || marker === "/") status = "in_progress";
    else if (marker === "!") status = "cancelled";
    out.push({ content, status });
  }
  return out;
}

/** Normalizes heterogeneous harness task statuses into the canonical 4-state wire enum. */
export function normalizeTodoStatus(raw: unknown): AgentTodoItem["status"] {
  switch (str(raw).toLowerCase().replace(/[\s-]+/g, "_")) {
    case "in_progress":
    case "inprogress":
    case "active":
    case "running":
    case "working":
    case "started":
    case "doing":
      return "in_progress";
    case "completed":
    case "complete":
    case "done":
    case "finished":
    case "resolved":
    case "x":
      return "completed";
    case "abandoned":
    case "cancelled":
    case "canceled":
    case "skipped":
    case "failed":
    case "aborted":
      return "cancelled";
    default:
      return "pending";
  }
}

/** Summarizes todo items while preserving `summary.total === items.length` and excluding `cancelled` from counts. */
export function summarizeTodoItems(items: readonly AgentTodoItem[]): AgentTodoList["summary"] {
  let completed = 0;
  let inProgress = 0;
  let pending = 0;
  for (const it of items) {
    if (it.status === "completed") completed += 1;
    else if (it.status === "in_progress") inProgress += 1;
    else if (it.status === "pending") pending += 1;
  }
  return {
    total: items.length,
    completed,
    inProgress,
    pending,
  };
}

function isDeletedTaskStatus(v: unknown): boolean {
  const norm = str(v).toLowerCase();
  return norm === "deleted" || norm === "delete" || norm === "removed";
}

function normalizeToolName(rawName: string): string {
  const trimmed = rawName.trim();
  const tail = trimmed.split(/[.:/]|__/).pop() ?? trimmed;
  return tail.trim().toLowerCase().replace(/_/g, "");
}

function normalizeTodoSource(rawName: string, normName: string): string {
  switch (normName) {
    case "updateplan":
    case "planupdate":
      return "update_plan";
    case "updatesteps":
      return "update_steps";
    case "writetodos":
      return "write_todos";
    case "updatetodolist":
      return "update_todo_list";
    default:
      return rawName.trim() || "TodoWrite";
  }
}

function parseToolInput(input: unknown): Record<string, unknown> | unknown[] | null {
  if (input == null) return null;
  let cur: unknown = input;
  for (let depth = 0; depth < MAX_JSON_UNWRAP_DEPTH && typeof cur === "string"; depth += 1) {
    const trimmed = cur.trim();
    if (!trimmed) return null;
    const ch = trimmed[0];
    if (ch !== "{" && ch !== "[" && ch !== '"') return null;
    try {
      cur = JSON.parse(trimmed) as unknown;
    } catch {
      return null;
    }
  }
  if (cur && typeof cur === "object") {
    return cur as Record<string, unknown> | unknown[];
  }
  return null;
}

function extractTaskIdFromResult(output: string | undefined): string | undefined {
  if (!output) return undefined;
  const trimmed = output.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      const fromJson = taskId(parsed.id) || taskId(parsed.taskId);
      if (fromJson) return fromJson;
    } catch {
      // Fall through to regex extraction.
    }
  }
  const m = TASK_RESULT_PRIMARY_ID_RE.exec(trimmed) ?? TASK_RESULT_FALLBACK_ID_RE.exec(trimmed);
  return m?.[1];
}

function buildTodoItem(v: unknown, index: number): AgentTodoItem | null {
  const row = obj(v);
  const content =
    str(row.content) ||
    str(row.subject) ||
    str(row.step) ||
    str(row.description) ||
    str(row.text) ||
    str(row.title) ||
    str(row.task) ||
    str(row.name) ||
    str(v);
  if (!content) return null;
  const priority = str(row.priority);
  const activeForm = str(row.activeForm) || str(row.active_form);
  return {
    id: taskId(row.id) || taskId(row.taskId) || String(index + 1),
    content,
    status: normalizeTodoStatus(
      row.status ?? (row.completed === true || row.done === true ? "completed" : undefined),
    ),
    ...(priority ? { priority } : {}),
    ...(activeForm ? { activeForm } : {}),
  };
}

function upsertTodoItem(
  list: readonly AgentTodoItem[],
  next: AgentTodoItem,
  maxItems: number,
): AgentTodoItem[] {
  const idx = list.findIndex((t) => t.id === next.id);
  if (idx >= 0) {
    const out = list.slice();
    out[idx] = next;
    return out;
  }
  if (list.length >= maxItems) return list.slice(0, maxItems);
  return [...list, next];
}

function extractOmpTodoItems(
  v: Record<string, unknown>,
  startIndex: number,
  maxItems: number,
): AgentTodoItem[] {
  const rawRows: unknown[] = [];
  const hasNonEmptyList = Array.isArray(v.list) && v.list.length > 0;
  const hasNonEmptyPhases = Array.isArray(v.phases) && v.phases.length > 0;
  const flatCandidate = v.items ?? v.tasks ?? v.todos;
  const hasNonEmptyFlat =
    (Array.isArray(flatCandidate) && flatCandidate.length > 0) ||
    typeof v.item === "string" ||
    typeof v.task === "string";

  if (hasNonEmptyList) {
    for (const entry of v.list as unknown[]) {
      if (entry && typeof entry === "object" && !Array.isArray(entry)) {
        const rec = entry as Record<string, unknown>;
        if (Array.isArray(rec.items)) {
          rawRows.push(...rec.items);
          continue;
        }
        if (Array.isArray(rec.tasks)) {
          rawRows.push(...rec.tasks);
          continue;
        }
      }
      rawRows.push(entry);
    }
  } else if (hasNonEmptyPhases) {
    for (const phase of v.phases as unknown[]) {
      if (phase && typeof phase === "object" && !Array.isArray(phase)) {
        const rec = phase as Record<string, unknown>;
        if (Array.isArray(rec.tasks)) rawRows.push(...rec.tasks);
        else if (Array.isArray(rec.items)) rawRows.push(...rec.items);
      }
    }
  } else if (hasNonEmptyFlat) {
    if (Array.isArray(flatCandidate)) {
      rawRows.push(...flatCandidate);
    } else if (typeof v.item === "string" || typeof v.task === "string") {
      rawRows.push(v.item ?? v.task);
    }
  }
  const out: AgentTodoItem[] = [];
  for (let i = 0; i < rawRows.length && out.length < maxItems; i += 1) {
    const parsed = buildTodoItem(rawRows[i], startIndex + out.length);
    if (parsed) out.push(parsed);
  }
  return out;
}

function collectOmpTargets(v: Record<string, unknown>): string[] {
  const out: string[] = [];
  const push = (val: unknown) => {
    const s = taskId(val);
    if (s) out.push(s);
  };
  const pushList = (arr: unknown) => {
    if (!Array.isArray(arr)) return;
    for (const el of arr) {
      if (typeof el === "string" || typeof el === "number") push(el);
      else if (el && typeof el === "object") {
        const r = el as Record<string, unknown>;
        push(r.id ?? r.taskId ?? r.content ?? r.task ?? r.title);
      }
    }
  };
  if (Array.isArray(v.task)) pushList(v.task);
  else push(v.task);
  push(v.id);
  push(v.taskId);
  push(v.item);
  push(v.content);
  push(v.phase);
  for (const arr of [v.tasks, v.items, v.phases]) {
    pushList(arr);
  }
  return out;
}

function applyOmpTodoOp(
  current: readonly AgentTodoItem[],
  v: Record<string, unknown>,
  maxItems: number,
): AgentTodoItem[] | null {
  const rawOp = str(v.op).toLowerCase();
  const op = /([a-z_]+)$/.exec(rawOp)?.[1] ?? rawOp;
  if (op === "view" || op === "list") return null;
  if (op === "clear" || op === "reset") return [];
  const hasContainer =
    Array.isArray(v.list) ||
    Array.isArray(v.phases) ||
    Array.isArray(v.items) ||
    Array.isArray(v.tasks) ||
    Array.isArray(v.todos);
  if (op === "init" || op === "plan" || op === "set" || op === "replace" || (!op && hasContainer)) {
    const next = extractOmpTodoItems(v, 0, maxItems);
    return hasContainer || next.length > 0 ? next : null;
  }
  if (op === "append" || op === "add") {
    const added = extractOmpTodoItems(v, current.length, maxItems);
    if (!added.length) return null;
    const usedIds = new Set(current.map((t) => t.id));
    let seq = current.length + 1;
    const merged = current.slice();
    for (const row of added) {
      let id = row.id;
      while (usedIds.has(id)) id = String(seq++);
      usedIds.add(id);
      if (merged.length < maxItems) merged.push({ ...row, id });
    }
    return merged;
  }
  const targets = collectOmpTargets(v);
  if (!targets.length) return null;
  const targetSet = new Set(targets.map((t) => t.toLowerCase()));
  const matches = (t: AgentTodoItem) =>
    targetSet.has(t.id.toLowerCase()) || targetSet.has(t.content.trim().toLowerCase());
  if (op === "rm" || op === "remove" || op === "delete") {
    return current.filter((t) => !matches(t));
  }
  let nextStatus: AgentTodoItem["status"] | null = null;
  if (op === "done" || op === "complete" || op === "completed" || op === "finish") nextStatus = "completed";
  else if (op === "start" || op === "in_progress" || op === "begin") nextStatus = "in_progress";
  else if (op === "drop" || op === "cancel" || op === "skip" || op === "abandon") nextStatus = "cancelled";
  else if (op === "block" || op === "unblock" || op === "pending") nextStatus = "pending";
  else if (op === "update") nextStatus = v.status !== undefined ? normalizeTodoStatus(v.status) : null;
  else return null;

  let changed = false;
  const updated = current.map((t) => {
    if (!matches(t)) return t;
    changed = true;
    const nextContent = op === "update" ? str(v.content) || str(v.subject) || str(v.title) || t.content : t.content;
    return { ...t, content: nextContent, ...(nextStatus ? { status: nextStatus } : {}) };
  });
  return changed ? updated : null;
}

function parseSnapshotTodoInput(
  normName: string,
  rawInput: unknown,
  parsedInput: Record<string, unknown> | unknown[] | null,
  maxItems: number,
): AgentTodoItem[] | null {
  let rows: unknown;
  if (Array.isArray(parsedInput)) {
    rows = parsedInput;
  } else if (parsedInput) {
    const rec = parsedInput;
    rows =
      normName === "updateplan" || normName === "planupdate"
        ? (rec.plan ?? rec.todos ?? rec.steps ?? rec.items)
        : normName === "updatesteps"
          ? (rec.steps ?? rec.todos ?? rec.plan ?? rec.items)
          : (rec.todos ?? rec.plan ?? rec.steps ?? rec.items);
  } else if (normName === "updatetodolist" && typeof rawInput === "string") {
    rows = rawInput;
  } else {
    return null;
  }

  for (let depth = 0; depth < MAX_JSON_UNWRAP_DEPTH && typeof rows === "string"; depth += 1) {
    const text = rows.trim();
    if (!text) return null;
    if (text.startsWith("[") || text.startsWith('"')) {
      try {
        rows = JSON.parse(text) as unknown;
      } catch {
        return null;
      }
    } else {
      const checks = markdownTasks(text);
      if (!checks.length) return null;
      rows = checks;
      break;
    }
  }

  if (!Array.isArray(rows)) return null;
  const out: AgentTodoItem[] = [];
  for (let i = 0; i < rows.length && out.length < maxItems; i += 1) {
    const parsed = buildTodoItem(rows[i], out.length);
    if (parsed) out.push(parsed);
  }
  if (rows.length > 0 && out.length === 0) return null;
  return out;
}

function slimCursorEvent(ev: ConvEvent): ConvEvent {
  if (ev.kind === "tool_call") return { ...ev, input: null };
  if (ev.kind === "tool_result") return { ...ev, output: "" };
  if (ev.kind === "user_message") return { ...ev, text: "", injected: undefined };
  if (ev.kind === "system") return { ...ev, text: "", summary: undefined };
  return ev;
}

export interface TodoProjectionOptions {
  maxItems?: number;
  ignoreSessionAndOrder?: boolean;
  batchToolResults?: ReadonlyMap<string, { output: string; isError: boolean }>;
}

const MAX_SEEN_TODO_EVENT_IDS = 512;

function comparePosPrimary(aPos: string, bPos: string): number {
  if (aPos === bPos) return 0;
  const aNum = /^\s*(\d+)/.exec(aPos)?.[1];
  const bNum = /^\s*(\d+)/.exec(bPos)?.[1];
  if (aNum && bNum) {
    const ai = BigInt(aNum);
    const bi = BigInt(bNum);
    if (ai !== bi) return ai < bi ? -1 : 1;
  }
  return aPos < bPos ? -1 : aPos > bPos ? 1 : 0;
}

function isFileSnapshotEventId(id: string | undefined): boolean {
  return typeof id === "string" && (id.startsWith("file:") || id.startsWith("tasks-dir:"));
}

function parseStepCallId(id: string | undefined): readonly [number, number] | null {
  if (typeof id !== "string") return null;
  const m = /^s(\d+):(?:c)?(\d+)$/i.exec(id);
  if (!m) return null;
  return [Number(m[1]), Number(m[2])];
}

/**
 * Unified, deterministic per-session todo projection shared across hostd and all clients.
 * Handles snapshot replacements (`TodoWrite`, `write_todos`, `update_plan`, `update_steps`,
 * `update_todo_list`), incremental Claude `TaskCreate`/`TaskUpdate`, stateful OMP `todo` ops,
 * and Antigravity per-turn / compaction checklist retirement.
 */
export class TodoProjection {
  readonly session: string;
  readonly harness: string;
  list?: AgentTodoList;
  generation = 0;

  private readonly maxItems: number;
  private readonly ignoreSessionAndOrder: boolean;
  private readonly batchToolResults?: ReadonlyMap<string, { output: string; isError: boolean }>;
  private last?: ConvEvent;
  private seenIds = new Set<string>();
  private pendingCreates = new Map<string, AgentTodoItem>();
  private turnBoundarySeen = false;
  private sawFullSnapshot = false;
  private nextTaskSeq = 1;

  constructor(session: string, harness: string, opts?: TodoProjectionOptions) {
    this.session = session;
    this.harness = harness;
    this.maxItems =
      typeof opts?.maxItems === "number" && Number.isFinite(opts.maxItems) && opts.maxItems > 0
        ? Math.floor(opts.maxItems)
        : TODO_PROJECTION_MAX_ITEMS;
    this.ignoreSessionAndOrder = Boolean(opts?.ignoreSessionAndOrder);
    this.batchToolResults = opts?.batchToolResults;
  }

  /**
   * True when an Antigravity session observed a compaction `CHECKPOINT` or `user_message`
   * after the latest observed todo (or before any todo in the tail), signalling callers not
   * to backfill older pages/transcript lines across the turn boundary.
   */
  hasTurnBoundary(): boolean {
    return this.turnBoundarySeen;
  }

  /** True when a complete snapshot replacement (`TodoWrite`/`update_steps`/OMP `init` etc.) was observed. */
  hasFullSnapshot(): boolean {
    return this.sawFullSnapshot;
  }

  /** Replaces projection state from a complete chronologically replayed backfill projection. */
  adoptFrom(other: TodoProjection): void {
    this.list = other.list;
    this.last = other.last;
    this.seenIds = new Set(other.seenIds);
    this.pendingCreates = new Map(other.pendingCreates);
    this.turnBoundarySeen = other.turnBoundarySeen;
    this.sawFullSnapshot = other.sawFullSnapshot;
    this.nextTaskSeq = other.nextTaskSeq;
    this.generation += 1;
  }

  private bumpTaskSeq(id: string): void {
    const n = Number.parseInt(id, 10);
    if (Number.isFinite(n) && String(n) === id && n >= this.nextTaskSeq) {
      this.nextTaskSeq = n + 1;
    } else if (!Number.isFinite(n)) {
      this.nextTaskSeq += 1;
    }
  }

  private allocateFallbackTaskId(): string {
    const used = new Set((this.list?.items ?? []).map((t) => t.id));
    while (used.has(String(this.nextTaskSeq))) {
      this.nextTaskSeq += 1;
    }
    const id = String(this.nextTaskSeq);
    this.nextTaskSeq += 1;
    return id;
  }

  private rememberSeen(id: string | undefined): void {
    if (!id) return;
    if (this.seenIds.size >= MAX_SEEN_TODO_EVENT_IDS) {
      const oldest = this.seenIds.values().next().value;
      if (oldest !== undefined) this.seenIds.delete(oldest);
    }
    this.seenIds.add(id);
  }

  private isStaleRelativeToLast(ev: ConvEvent, last: ConvEvent): boolean {
    if (last.id === ev.id || (ev.id && this.seenIds.has(ev.id))) return true;
    if (ev.pos && last.pos) {
      const posCmp = comparePosPrimary(ev.pos, last.pos);
      if (posCmp < 0) return true;
      if (posCmp > 0) return false;
      // Same transcript position: respect causal timestamps and parallel TaskCreate tool_results
      // instead of letting UUID lexicographic tie-breaking or kindRank drop valid updates.
      if (ev.ts > 0 && last.ts > 0 && ev.ts !== last.ts) {
        return ev.ts < last.ts;
      }
      if (ev.kind === "tool_result" && this.pendingCreates.has(ev.call_id)) {
        return false;
      }
      return compareConvEvents(ev, last) < 0;
    }
    if (ev.ts < last.ts) return true;
    // File snapshots lack a transcript cursor; do not let a file snapshot in the same 1s ISO second
    // (e.g. APFS sub-ms task.md mtimeMs vs 1s ISO transcript `.000ms`) overwrite a cursor-backed event
    // or resurrect todos across a turn boundary.
    if (!ev.pos && last.pos && isFileSnapshotEventId(ev.id) && Math.floor(ev.ts / 1000) <= Math.floor(last.ts / 1000)) {
      return true;
    }
    // Same-second cursorless events with Antigravity `s<step>:c<call>` IDs: reject lower step/call numbers.
    if (ev.ts === last.ts) {
      const evStep = parseStepCallId(ev.id);
      const lastStep = parseStepCallId(last.id);
      if (evStep && lastStep) {
        if (evStep[0] !== lastStep[0]) return evStep[0] < lastStep[0];
        if (evStep[1] !== lastStep[1]) return evStep[1] < lastStep[1];
      }
    }
    return false;
  }

  observe(ev: ConvEvent): boolean {
    if (ev.partial || ev.truncated) return false;
    if (!this.ignoreSessionAndOrder && ev.session !== this.session) return false;

    const last = this.last;
    if (!this.ignoreSessionAndOrder && last && this.isStaleRelativeToLast(ev, last)) {
      return false;
    }

    if (isAntigravityHarness(this.harness) && isAntigravityTurnBoundaryEvent(ev)) {
      this.turnBoundarySeen = true;
      this.rememberSeen(ev.id);
      this.last = slimCursorEvent(ev);
      this.pendingCreates.clear();
      if (this.list && this.list.items.length > 0) {
        const empty: AgentTodoItem[] = [];
        const nextTs = this.ignoreSessionAndOrder ? ev.ts || this.list.updatedAt : ev.ts;
        this.list = {
          items: empty,
          source: this.list.source,
          harness: this.harness,
          updatedAt: nextTs,
          summary: summarizeTodoItems(empty),
        };
        this.generation += 1;
        return true;
      }
      return false;
    }

    let items: AgentTodoItem[];
    let source: string;
    let isSnapshot = isFileSnapshotEventId(ev.id);
    if (ev.kind === "tool_result") {
      const created = this.pendingCreates.get(ev.call_id);
      if (!created) return false;
      this.pendingCreates.delete(ev.call_id);
      if (ev.is_error) return false;
      const id = extractTaskIdFromResult(ev.output);
      if (!id) return false;
      source = "TaskCreate";
      this.bumpTaskSeq(id);
      items = upsertTodoItem(this.list?.items ?? [], { ...created, id }, this.maxItems);
    } else if (ev.kind === "tool_call") {
      const rawSource = ev.name ?? "";
      if (!rawSource) return false;
      const name = normalizeToolName(rawSource);
      if (
        name !== "todo" &&
        name !== "taskcreate" &&
        name !== "taskupdate" &&
        !SNAPSHOT_TOOL_NAMES.has(name)
      ) {
        return false;
      }
      const parsedInput = parseToolInput(ev.input);

      if (name === "todo") {
        if (!parsedInput || Array.isArray(parsedInput)) return false;
        const nextItems = applyOmpTodoOp(this.list?.items ?? [], parsedInput, this.maxItems);
        if (nextItems === null) return false;
        const op = str(parsedInput.op).toLowerCase();
        if (op === "init" || op === "clear" || op === "replace" || op === "set") {
          isSnapshot = true;
        }
        source = rawSource.trim() || "todo";
        items = nextItems;
      } else if (name === "taskcreate" || name === "taskupdate") {
        if (!parsedInput || Array.isArray(parsedInput)) return false;
        const v = parsedInput;
        const explicitId = taskId(v.taskId) || taskId(v.id);
        if (name === "taskupdate") {
          if (!explicitId) return false;
          if (isDeletedTaskStatus(v.status)) {
            items = (this.list?.items ?? []).filter((t) => t.id !== explicitId);
          } else {
            const prev = this.list?.items.find((t) => t.id === explicitId);
            const nextContent =
              str(v.subject) || str(v.title) || str(v.content) || prev?.content || str(v.description);
            if (!nextContent) return false;
            const next = buildTodoItem(
              {
                ...prev,
                ...v,
                id: explicitId,
                content: nextContent,
                status: v.status !== undefined ? v.status : prev?.status,
                priority: str(v.priority) || prev?.priority,
                activeForm: str(v.activeForm) || str(v.active_form) || prev?.activeForm,
              },
              0,
            );
            if (!next) return false;
            items = upsertTodoItem(this.list?.items ?? [], next, this.maxItems);
          }
          source = rawSource.trim() || "TaskUpdate";
        } else {
          const content = str(v.subject) || str(v.title) || str(v.content) || str(v.description);
          if (!content) return false;
          const nextBase = buildTodoItem(
            {
              ...v,
              id: explicitId,
              content,
              status: v.status !== undefined ? v.status : "pending",
              priority: str(v.priority) || undefined,
              activeForm: str(v.activeForm) || str(v.active_form) || undefined,
            },
            0,
          );
          if (!nextBase) return false;
          let resolvedId = explicitId;
          if (!resolvedId) {
            if (this.batchToolResults) {
              const resEntry = ev.call_id ? this.batchToolResults.get(ev.call_id) : undefined;
              if (resEntry?.isError) return false;
              if (resEntry) {
                const resultId = extractTaskIdFromResult(resEntry.output);
                if (!resultId) return false;
                resolvedId = resultId;
              } else {
                resolvedId = this.allocateFallbackTaskId();
              }
            } else {
              if (this.pendingCreates.size >= this.maxItems) {
                this.pendingCreates.delete(this.pendingCreates.keys().next().value!);
              }
              this.pendingCreates.set(ev.call_id, nextBase);
              return false;
            }
          }
          this.bumpTaskSeq(resolvedId);
          source = rawSource.trim() || "TaskCreate";
          items = upsertTodoItem(this.list?.items ?? [], { ...nextBase, id: resolvedId }, this.maxItems);
        }
      } else if (SNAPSHOT_TOOL_NAMES.has(name)) {
        const parsed = parseSnapshotTodoInput(name, ev.input, parsedInput, this.maxItems);
        if (parsed === null) return false;
        isSnapshot = true;
        source = normalizeTodoSource(rawSource, name);
        items = parsed;
      } else {
        return false;
      }
    } else {
      return false;
    }

    items = items.slice(0, this.maxItems);
    if (isSnapshot) this.sawFullSnapshot = true;
    this.turnBoundarySeen = false;
    this.rememberSeen(ev.id);
    this.last = slimCursorEvent(ev);
    this.generation += 1;
    const nextTs = this.ignoreSessionAndOrder ? ev.ts || (this.list?.updatedAt ?? 0) : ev.ts;
    this.list = {
      items,
      source,
      harness: this.harness,
      updatedAt: nextTs,
      summary: summarizeTodoItems(items),
    };
    return true;
  }
}

/**
 * Extracts a normalized `AgentTodoList` from an ordered `ConvEvent[]` transcript using the
 * unified `TodoProjection` engine (including `TaskCreate`/`tool_result` ID binding with
 * sequential fallback IDs when `tool_result` is absent, and Antigravity turn/compaction retirement).
 */
export function extractTodoListFromEvents(
  events: readonly ConvEvent[],
  harness: string,
  opts?: { preserveEmptyClear?: boolean; maxItems?: number },
): AgentTodoList | null {
  if (!Array.isArray(events) || events.length === 0) return null;

  const batchToolResults = new Map<string, { output: string; isError: boolean }>();
  for (const ev of events) {
    if (ev.kind === "tool_result" && ev.call_id && typeof ev.output === "string") {
      batchToolResults.set(ev.call_id, { output: ev.output, isError: Boolean(ev.is_error) });
    }
  }

  const proj = new TodoProjection("", harness || "unknown", {
    maxItems: opts?.maxItems ?? TODO_FALLBACK_MAX_ITEMS,
    ignoreSessionAndOrder: true,
    batchToolResults,
  });
  for (let i = 0; i < events.length; i += 1) {
    proj.observe(events[i]!);
  }

  const list = proj.list;
  if (!list) return null;
  if (list.items.length === 0 && !(opts?.preserveEmptyClear && list.updatedAt > 0)) return null;
  return list;
}
