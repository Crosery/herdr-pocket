import { execFile } from "node:child_process";
import { open as openFile, readlink, stat } from "node:fs/promises";
import { basename } from "node:path";
import { promisify } from "node:util";
import { compareConvEvents } from "@herdr-pocket/protocol";
import { markdownTasks } from "./nativeTodo.ts";
import { resolveDarwinLsofBin } from "./sessionhint.ts";
import type {
  Agent,
  AgentProcessDetail,
  AgentProcessInfo,
  AgentProcessStdioTarget,
  AgentTodoItem,
  AgentTodoList,
  ConvEvent,
} from "@herdr-pocket/protocol";
import type { ProcessInfo } from "./ports.ts";

const execFileAsync = promisify(execFile);

export const PROCESS_DETAIL_CMD_TIMEOUT_MS = 2_000;
export const PROCESS_DETAIL_OUTPUT_MAX_BYTES = 16_384;
export const PROCESS_DETAIL_CMD_MAX_CHARS = 2_048;
export const PROCESS_DETAIL_MAX_CHILDREN = 32;
const PROCESS_EXEC_MAX_BUFFER_BYTES = 256 * 1024;
const SECONDS_PER_MINUTE = 60;
const SECONDS_PER_HOUR = 3_600;
const SECONDS_PER_DAY = 86_400;
const BYTES_PER_KB = 1_024;

// Bound per-agent snapshot size; never transmit arbitrary argv, environments or files.
const MAX_PROCESSES = 128,
  MAX_ITEMS = 96,
  MAX_TEXT = 512;
const obj = (v: unknown): Record<string, unknown> =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
const str = (v: unknown) => (typeof v === "string" ? v.trim().slice(0, MAX_TEXT) : "");
const taskId = (v: unknown) => (typeof v === "number" && Number.isSafeInteger(v) ? String(v) : str(v));
const status = (v: unknown): AgentTodoItem["status"] => {
  switch (str(v).toLowerCase().replace(/[\s-]+/g, "_")) {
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
};
const isDeletedTaskStatus = (v: unknown): boolean => {
  const norm = str(v).toLowerCase();
  return norm === "deleted" || norm === "delete" || norm === "removed";
};
function upsertTodoItem(list: readonly AgentTodoItem[], next: AgentTodoItem): AgentTodoItem[] {
  const idx = list.findIndex((t) => t.id === next.id);
  if (idx >= 0) {
    const out = list.slice();
    out[idx] = next;
    return out;
  }
  return [...list, next];
}
function extractOmpTodoItems(v: Record<string, unknown>, startIndex = 0): AgentTodoItem[] {
  const rawRows: unknown[] = [];
  if (Array.isArray(v.list)) {
    for (const entry of v.list) {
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
  } else if (Array.isArray(v.phases)) {
    for (const phase of v.phases) {
      if (phase && typeof phase === "object" && !Array.isArray(phase)) {
        const rec = phase as Record<string, unknown>;
        if (Array.isArray(rec.tasks)) rawRows.push(...rec.tasks);
        else if (Array.isArray(rec.items)) rawRows.push(...rec.items);
      }
    }
  } else {
    const flat = v.items ?? v.tasks ?? v.todos;
    if (Array.isArray(flat)) {
      rawRows.push(...flat);
    } else if (typeof v.item === "string" || typeof v.task === "string") {
      rawRows.push(v.item ?? v.task);
    }
  }
  const out: AgentTodoItem[] = [];
  for (let i = 0; i < rawRows.length && out.length < MAX_ITEMS; i += 1) {
    const parsed = item(rawRows[i], startIndex + out.length);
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
  push(v.task);
  push(v.id);
  push(v.taskId);
  push(v.item);
  push(v.content);
  for (const arr of [v.tasks, v.items]) {
    if (Array.isArray(arr)) {
      for (const el of arr) {
        if (typeof el === "string" || typeof el === "number") push(el);
        else if (el && typeof el === "object") {
          const r = el as Record<string, unknown>;
          push(r.id ?? r.taskId ?? r.content ?? r.task ?? r.title);
        }
      }
    }
  }
  return out;
}
function applyOmpTodoOp(current: readonly AgentTodoItem[], v: Record<string, unknown>): AgentTodoItem[] | null {
  const rawOp = str(v.op).toLowerCase();
  const op = /([a-z_]+)$/.exec(rawOp)?.[1] ?? rawOp;
  if (op === "view" || op === "list") return null;
  if (op === "clear" || op === "reset") return [];
  if (
    op === "init" ||
    op === "plan" ||
    op === "set" ||
    op === "replace" ||
    (!op && (Array.isArray(v.list) || Array.isArray(v.phases) || Array.isArray(v.items) || Array.isArray(v.tasks) || Array.isArray(v.todos)))
  ) {
    const hasContainer =
      Array.isArray(v.list) || Array.isArray(v.phases) || Array.isArray(v.items) || Array.isArray(v.tasks) || Array.isArray(v.todos);
    const next = extractOmpTodoItems(v, 0);
    return hasContainer || next.length > 0 ? next : null;
  }
  if (op === "append" || op === "add") {
    const added = extractOmpTodoItems(v, current.length);
    if (!added.length) return null;
    const usedIds = new Set(current.map((t) => t.id));
    let seq = current.length + 1;
    const merged = current.slice();
    for (const row of added) {
      let id = row.id;
      while (usedIds.has(id)) id = String(seq++);
      usedIds.add(id);
      merged.push({ ...row, id });
    }
    return merged;
  }
  const targets = collectOmpTargets(v);
  if (!targets.length) return null;
  const targetSet = new Set(targets.map((t) => t.toLowerCase()));
  const matches = (t: AgentTodoItem) => targetSet.has(t.id.toLowerCase()) || targetSet.has(t.content.trim().toLowerCase());
  if (op === "rm" || op === "remove" || op === "delete") {
    return current.filter((t) => !matches(t));
  }
  let nextStatus: AgentTodoItem["status"] | null = null;
  if (op === "done" || op === "complete" || op === "completed" || op === "finish") nextStatus = "completed";
  else if (op === "start" || op === "in_progress" || op === "begin") nextStatus = "in_progress";
  else if (op === "drop" || op === "cancel" || op === "skip" || op === "abandon") nextStatus = "cancelled";
  else if (op === "block" || op === "unblock" || op === "pending") nextStatus = "pending";
  else if (op === "update") nextStatus = v.status !== undefined ? status(v.status) : null;
  else return null;

  let changed = false;
  const updated = current.map((t) => {
    if (!matches(t)) return t;
    changed = true;
    const nextContent = op === "update" ? str(v.content ?? v.subject ?? v.title) || t.content : t.content;
    return { ...t, content: nextContent, ...(nextStatus ? { status: nextStatus } : {}) };
  });
  return changed ? updated : null;
}
function item(v: unknown, index: number): AgentTodoItem | null {
  const row = obj(v),
    content = str(
      row.content ?? row.subject ?? row.step ?? row.description ?? row.text ?? row.title ?? row.task ?? row.name ?? v,
    );
  if (!content) return null;
  return {
    id: taskId(row.id ?? row.taskId) || String(index + 1),
    content,
    status: status(row.status ?? (row.completed === true || row.done === true ? "completed" : undefined)),
    ...(str(row.priority) ? { priority: str(row.priority) } : {}),
    ...(str(row.activeForm ?? row.active_form) ? { activeForm: str(row.activeForm ?? row.active_form) } : {}),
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
      items = upsertTodoItem(this.list?.items ?? [], { ...created, id });
    } else if (ev.kind === "tool_call") {
      source = ev.name;
      const name = source.toLowerCase().split(/[.:/]|__/).pop()?.replace(/_/g, "");
      let input = ev.input;
      if (typeof input === "string") {
        try {
          input = JSON.parse(input);
        } catch {
          return false;
        }
      }
      const v = obj(input);
      if (name === "todo") {
        const nextItems = applyOmpTodoOp(this.list?.items ?? [], v);
        if (!nextItems) return false;
        items = nextItems;
      } else if (name === "taskcreate" || name === "taskupdate") {
        const id = taskId(v.taskId ?? v.id);
        if (name === "taskupdate" && id && isDeletedTaskStatus(v.status)) {
          items = (this.list?.items ?? []).filter((t) => t.id !== id);
        } else {
          const prev = id ? this.list?.items.find((t) => t.id === id) : undefined;
          const next = item(
            {
              ...prev,
              ...v,
              id,
              content: v.content ?? v.subject ?? v.title ?? prev?.content,
              status: v.status !== undefined ? v.status : prev?.status,
              priority: str(v.priority) || prev?.priority,
              activeForm: str(v.activeForm ?? v.active_form) || prev?.activeForm,
            },
            0,
          );
          if (!next) return false;
          if (!id) {
            if (name !== "taskcreate") return false;
            if (this.pendingCreates.size >= MAX_ITEMS)
              this.pendingCreates.delete(this.pendingCreates.keys().next().value!);
            this.pendingCreates.set(ev.call_id, next);
            return false;
          }
          items = upsertTodoItem(this.list?.items ?? [], next);
        }
      } else {
        if (
          !["todowrite", "writetodos", "updateplan", "planupdate", "updatesteps", "updatetodolist"].includes(name ?? "")
        )
          return false;
        let rows = v.todos ?? v.plan ?? v.steps ?? v.items;
        for (let depth = 0; depth < 3 && typeof rows === "string"; depth += 1) {
          const text = rows.trim();
          if (text.startsWith("[") || text.startsWith('"')) {
            try {
              rows = JSON.parse(text);
            } catch {
              return false;
            }
          } else {
            const checks = markdownTasks(text);
            if (!checks.length) return false;
            rows = checks;
            break;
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

// ---------------------------------------------------------------------------
// Single-Process Execution Detail Inspection (Strict Ownership + Redaction)
// ---------------------------------------------------------------------------

const REDACT_PATTERNS: ReadonlyArray<[RegExp, string]> = [
  [/(\bBearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, "$1[REDACTED]"],
  [/(\bBasic\s+)[A-Za-z0-9+/=]{8,}/gi, "$1[REDACTED]"],
  [/\b((?:sk|pk|ghp|gho|ghu|ghs|glpat|xoxb|xoxp|AKIA)[-_A-Za-z0-9]{10,})\b/g, "[REDACTED]"],
  [
    /((?:API_KEY|ACCESS_KEY|SECRET_KEY|AUTH_TOKEN|ACCESS_TOKEN|PASSWORD|PASSWD|PRIVATE_KEY|COOKIE|AUTHORIZATION)\s*[=:]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi,
    "$1[REDACTED]",
  ],
];

const SENSITIVE_LOG_PATH_RE =
  /(?:^|[\\/])(?:\.ssh|\.aws|\.gnupg|\.env(?:\.[^\\/]*)?|keychain|cookies?|secrets?|credentials?|tokens?|passwords?)(?:$|[\\/])|\.(?:pem|key|p12|pfx|jks|keystore)$/i;

const COMMAND_TOOL_NAMES = new Set([
  "run_command",
  "runcommand",
  "bash",
  "exec",
  "shell",
  "command",
  "execute_command",
  "run_shell_command",
  "terminal",
]);

/** Redacts tokens, passwords, and API keys from process command lines and output tails. */
export function redactProcessText(raw: string, maxChars = PROCESS_DETAIL_OUTPUT_MAX_BYTES): string {
  if (!raw) return "";
  let out = raw;
  for (const [re, replacement] of REDACT_PATTERNS) {
    out = out.replace(re, replacement);
  }
  return out.length > maxChars ? out.slice(-maxChars) : out;
}

function parseElapsedSec(raw: string): number | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const dayMatch = /^(\d+)-(\d+):(\d+):(\d+)$/.exec(trimmed);
  if (dayMatch) {
    return (
      Number(dayMatch[1]) * SECONDS_PER_DAY +
      Number(dayMatch[2]) * SECONDS_PER_HOUR +
      Number(dayMatch[3]) * SECONDS_PER_MINUTE +
      Number(dayMatch[4])
    );
  }
  const parts = trimmed.split(":").map((p) => Number.parseInt(p, 10));
  if (parts.some((n) => !Number.isFinite(n) || n < 0)) return undefined;
  if (parts.length === 3) return parts[0]! * SECONDS_PER_HOUR + parts[1]! * SECONDS_PER_MINUTE + parts[2]!;
  if (parts.length === 2) return parts[0]! * SECONDS_PER_MINUTE + parts[1]!;
  if (parts.length === 1) return parts[0]!;
  return undefined;
}

export interface ParsedPosixPsDetail {
  pid: number;
  ppid: number;
  state: string;
  elapsedSec?: number;
  cpuPct?: number;
  rssKb?: number;
  command: string;
}

/** Parses one line from `ps -o pid=,ppid=,stat=,etime=,%cpu=,rss=,args= -p <pid>`. */
export function parsePosixPsDetailLine(line: string): ParsedPosixPsDetail | null {
  const m = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+([\d.]+)\s+(\d+)\s*(.*)$/.exec(line.trim());
  if (!m) return null;
  const pid = Number.parseInt(m[1]!, 10);
  const ppid = Number.parseInt(m[2]!, 10);
  const state = m[3]!;
  const elapsedSec = parseElapsedSec(m[4]!);
  const cpuPct = Number.parseFloat(m[5]!);
  const rssKb = Number.parseInt(m[6]!, 10);
  const command = (m[7] ?? "").trim();
  if (!Number.isFinite(pid) || pid <= 0) return null;
  return {
    pid,
    ppid: Number.isFinite(ppid) ? ppid : 0,
    state,
    ...(elapsedSec !== undefined ? { elapsedSec } : {}),
    ...(Number.isFinite(cpuPct) ? { cpuPct } : {}),
    ...(Number.isFinite(rssKb) && rssKb >= 0 ? { rssKb } : {}),
    command,
  };
}

export interface ParsedLsofDetail {
  cwd?: string;
  stdioTargets: AgentProcessStdioTarget[];
}

/** Parses `lsof -n -P -a -p <pid> -d cwd,1,2 -F fn` field output cleanly. */
export function parseLsofStdioAndCwd(raw: string): ParsedLsofDetail {
  let currentFd: string | null = null;
  let cwd: string | undefined;
  const stdioTargets: AgentProcessStdioTarget[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line) continue;
    const tag = line[0];
    const value = line.slice(1).trim();
    if (tag === "f") {
      currentFd = value;
    } else if (tag === "n" && value) {
      if (currentFd === "cwd" && !cwd) {
        cwd = value;
      } else if (currentFd === "1") {
        stdioTargets.push({ fd: "stdout", target: value });
      } else if (currentFd === "2") {
        stdioTargets.push({ fd: "stderr", target: value });
      }
    }
  }
  return { ...(cwd ? { cwd } : {}), stdioTargets };
}

/** Returns true only for safe regular non-device, non-sensitive log file paths. */
export function isReadableRegularLogTarget(targetPath: string): boolean {
  const t = targetPath.trim();
  if (!t || (!t.startsWith("/") && !/^[A-Za-z]:[\\/]/.test(t))) return false;
  if (
    t.startsWith("/dev/") ||
    t.startsWith("/proc/") ||
    t.startsWith("/sys/") ||
    t.startsWith("pipe:") ||
    t.startsWith("socket:") ||
    t.startsWith("anon_inode:") ||
    t.startsWith("->")
  ) {
    return false;
  }
  if (SENSITIVE_LOG_PATH_RE.test(t)) return false;
  return true;
}

async function readLogFileTailSafe(
  filePath: string,
  maxBytes = PROCESS_DETAIL_OUTPUT_MAX_BYTES,
): Promise<{ text: string; truncated: boolean } | null> {
  if (!isReadableRegularLogTarget(filePath)) return null;
  try {
    const info = await stat(filePath);
    if (!info.isFile() || info.size <= 0) return null;
    const readLen = Math.min(info.size, maxBytes);
    const offset = Math.max(0, info.size - readLen);
    const fh = await openFile(filePath, "r");
    try {
      const buf = Buffer.alloc(readLen);
      const { bytesRead } = await fh.read(buf, 0, readLen, offset);
      if (bytesRead <= 0) return null;
      const rawText = buf.subarray(0, bytesRead).toString("utf8");
      const text = redactProcessText(rawText, maxBytes);
      return { text, truncated: info.size > readLen };
    } finally {
      await fh.close();
    }
  } catch {
    return null;
  }
}

function extractCommandStringFromToolInput(input: unknown): string {
  if (typeof input === "string") {
    const trimmed = input.trim();
    if (trimmed.startsWith("{")) {
      try {
        return extractCommandStringFromToolInput(JSON.parse(trimmed));
      } catch {
        return trimmed;
      }
    }
    return trimmed;
  }
  if (input && typeof input === "object" && !Array.isArray(input)) {
    const rec = input as Record<string, unknown>;
    const val =
      rec.CommandLine ??
      rec.command ??
      rec.cmd ??
      rec.script ??
      rec.input ??
      (Array.isArray(rec.argv) ? rec.argv.join(" ") : undefined);
    if (typeof val === "string") return val.trim();
  }
  return "";
}

function tokenizeProcessNeedle(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[\s/\\:=,"'`()[\]{};|&]+/)
    .filter((tok) => tok.length >= 3 && !["node", "bash", "zsh", "sh", "env", "usr", "bin", "opt", "local", "lib", "var", "tmp", "users", "home"].includes(tok));
}

/**
 * Correlates a running process with the most relevant recent shell/command tool execution
 * from ChatUI / Uniflo `ConvEvent[]` when OS stdout is bound to a PTY/pipe rather than a file.
 */
export function matchCommandOutputFromEvents(
  proc: Pick<AgentProcessInfo, "name" | "command" | "pid">,
  events: readonly ConvEvent[],
): { output: string; outputSource: string; outputTruncated: boolean } | null {
  if (!Array.isArray(events) || events.length === 0) return null;
  const resultByCallId = new Map<string, { output: string; isError: boolean }>();
  for (const ev of events) {
    if (ev.kind === "tool_result" && ev.call_id && typeof ev.output === "string") {
      resultByCallId.set(ev.call_id, { output: ev.output, isError: Boolean(ev.is_error) });
    }
  }

  const procTokens = new Set<string>([
    ...tokenizeProcessNeedle(proc.name),
    ...tokenizeProcessNeedle(proc.command),
  ]);
  if (procTokens.size === 0 && proc.name) {
    procTokens.add(proc.name.toLowerCase());
  }

  let best: { score: number; idx: number; toolName: string; cmd: string; output: string } | null = null;
  for (let i = 0; i < events.length; i += 1) {
    const ev = events[i]!;
    if (ev.kind !== "tool_call") continue;
    const normTool = (ev.name ?? "").trim().split(/[:.]|__/).pop()?.toLowerCase() ?? "";
    if (!COMMAND_TOOL_NAMES.has(normTool)) continue;
    const cmdText = extractCommandStringFromToolInput(ev.input);
    if (!cmdText) continue;
    const res = ev.call_id ? resultByCallId.get(ev.call_id) : undefined;
    const cmdLower = cmdText.toLowerCase();
    let score = 0;
    if (proc.pid > 0 && cmdLower.includes(String(proc.pid))) score += 8;
    for (const tok of procTokens) {
      if (cmdLower.includes(tok)) score += tok.length >= 6 ? 3 : 2;
    }
    if (score === 0) continue;
    if (res && res.output.trim().length > 0) score += 2;
    if (!best || score > best.score || (score === best.score && i > best.idx)) {
      best = {
        score,
        idx: i,
        toolName: ev.name || normTool,
        cmd: cmdText,
        output: res?.output ?? "",
      };
    }
  }

  if (!best) return null;
  const header = `$ ${redactProcessText(best.cmd, PROCESS_DETAIL_CMD_MAX_CHARS)}`;
  const body = best.output.trim()
    ? redactProcessText(best.output, PROCESS_DETAIL_OUTPUT_MAX_BYTES)
    : "（命令正在运行中，尚无落盘输出结果）";
  const combined = `${header}\n\n${body}`;
  const truncated = best.output.length > PROCESS_DETAIL_OUTPUT_MAX_BYTES;
  return {
    output: combined,
    outputSource: `命令执行记录 · ${best.toolName}`,
    outputTruncated: truncated,
  };
}

export interface InspectProcessDetailOptions {
  agent: Agent;
  pid: number;
  knownProcess?: AgentProcessInfo;
  allAgentProcesses: readonly AgentProcessInfo[];
  recentEvents?: readonly ConvEvent[];
  readTerminalTail?: () => Promise<string>;
  platform?: NodeJS.Platform;
}

/**
 * Collects live process metadata, direct children, listening ports, and redacted execution output
 * (preferring regular redirected stdout/stderr logs, then matched command tool output, then terminal tail).
 */
export async function inspectAgentProcessDetail(
  opts: InspectProcessDetailOptions,
): Promise<AgentProcessDetail> {
  const { agent, pid, knownProcess, allAgentProcesses, recentEvents = [], readTerminalTail } = opts;
  const plat = opts.platform ?? process.platform;
  const capturedAt = Date.now();

  let parsedPs: ParsedPosixPsDetail | null = null;
  let startedAt: string | undefined;
  let cwd: string | undefined;
  let stdioTargets: AgentProcessStdioTarget[] = [];
  let alive = Boolean(knownProcess);

  if (plat === "win32") {
    try {
      const psScript = `Get-CimInstance Win32_Process -Filter "ProcessId=${Math.floor(pid)}" | Select-Object ProcessId,ParentProcessId,Name,CommandLine,WorkingSetSize | ConvertTo-Json -Compress`;
      const { stdout } = await execFileAsync(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-Command", psScript],
        { timeout: PROCESS_DETAIL_CMD_TIMEOUT_MS, maxBuffer: PROCESS_EXEC_MAX_BUFFER_BYTES },
      );
      const raw = stdout.trim();
      if (raw) {
        const rec = JSON.parse(raw) as Record<string, unknown>;
        alive = true;
        const ws = typeof rec.WorkingSetSize === "number" ? Math.round(rec.WorkingSetSize / BYTES_PER_KB) : undefined;
        parsedPs = {
          pid: Number(rec.ProcessId ?? pid),
          ppid: Number(rec.ParentProcessId ?? knownProcess?.ppid ?? 0),
          state: "R",
          ...(ws !== undefined ? { rssKb: ws } : {}),
          command: typeof rec.CommandLine === "string" && rec.CommandLine.trim()
            ? rec.CommandLine.trim()
            : knownProcess?.command ?? String(rec.Name ?? ""),
        };
      } else {
        alive = false;
      }
    } catch {
      // Keep knownProcess snapshot fallback
    }
  } else {
    try {
      const { stdout } = await execFileAsync(
        "ps",
        ["-o", "pid=,ppid=,stat=,etime=,%cpu=,rss=,args=", "-p", String(Math.floor(pid))],
        { timeout: PROCESS_DETAIL_CMD_TIMEOUT_MS, maxBuffer: PROCESS_EXEC_MAX_BUFFER_BYTES },
      );
      const line = stdout
        .split(/\r?\n/)
        .map((l) => l.trim())
        .find(Boolean);
      if (line) {
        parsedPs = parsePosixPsDetailLine(line);
        alive = Boolean(parsedPs);
      } else {
        alive = false;
      }
    } catch {
      alive = false;
    }

    if (alive) {
      try {
        const { stdout } = await execFileAsync("ps", ["-o", "lstart=", "-p", String(Math.floor(pid))], {
          timeout: PROCESS_DETAIL_CMD_TIMEOUT_MS,
          maxBuffer: PROCESS_EXEC_MAX_BUFFER_BYTES,
        });
        const lstart = stdout.trim();
        if (lstart) startedAt = lstart;
      } catch {
        // Optional start timestamp
      }

      if (plat === "linux") {
        try {
          cwd = await readlink(`/proc/${Math.floor(pid)}/cwd`);
        } catch {
          // ignore
        }
        for (const [fdNum, fdName] of [
          ["1", "stdout"],
          ["2", "stderr"],
        ] as const) {
          try {
            const target = await readlink(`/proc/${Math.floor(pid)}/fd/${fdNum}`);
            if (target) stdioTargets.push({ fd: fdName, target });
          } catch {
            // ignore
          }
        }
      } else {
        try {
          const lsofBin = process.platform === "darwin" ? resolveDarwinLsofBin() : "lsof";
          const { stdout } = await execFileAsync(
            lsofBin,
            ["-n", "-P", "-a", "-p", String(Math.floor(pid)), "-d", "cwd,1,2", "-F", "fn"],
            { timeout: PROCESS_DETAIL_CMD_TIMEOUT_MS, maxBuffer: PROCESS_EXEC_MAX_BUFFER_BYTES },
          );
          const lsof = parseLsofStdioAndCwd(stdout);
          cwd = lsof.cwd;
          stdioTargets = lsof.stdioTargets;
        } catch {
          // Optional lsof inspection
        }
      }
    }
  }

  const fullCommand = redactProcessText(
    parsedPs?.command || knownProcess?.command || knownProcess?.name || `PID ${pid}`,
    PROCESS_DETAIL_CMD_MAX_CHARS,
  );
  const name = knownProcess?.name || basename(fullCommand.split(/\s+/)[0] || "") || `pid-${pid}`;
  const ppid = parsedPs?.ppid ?? knownProcess?.ppid ?? 0;

  // Direct child processes belonging to this PID inside the agent's process tree
  const children = allAgentProcesses
    .filter((p) => p.ppid === pid && p.pid !== pid)
    .slice(0, PROCESS_DETAIL_MAX_CHILDREN);

  // Listening ports owned by this PID
  const portSet = new Set<number>(knownProcess?.ports ?? []);
  for (const lp of agent.listeningPorts ?? []) {
    if (lp.pid === pid) portSet.add(lp.port);
  }
  const ports = [...portSet].sort((a, b) => a - b);

  // Resolve detailed execution output (1: redirected regular log file -> 2: matched command tool output -> 3: terminal tail)
  let output: string | undefined;
  let outputSource: string | undefined;
  let outputTruncated = false;

  const uniqueLogTargets = new Set<string>();
  for (const st of stdioTargets) {
    if (!isReadableRegularLogTarget(st.target) || uniqueLogTargets.has(st.target)) continue;
    uniqueLogTargets.add(st.target);
    const tail = await readLogFileTailSafe(st.target);
    if (tail && tail.text.trim()) {
      output = tail.text;
      outputSource = `${st.fd} 日志 · ${basename(st.target)}`;
      outputTruncated = tail.truncated;
      break;
    }
  }

  if (!output && recentEvents.length > 0) {
    const matched = matchCommandOutputFromEvents({ pid, name, command: fullCommand }, recentEvents);
    if (matched) {
      output = matched.output;
      outputSource = matched.outputSource;
      outputTruncated = matched.outputTruncated;
    }
  }

  if (!output && readTerminalTail && (pid === agent.programPid || ppid === agent.programPid || !alive)) {
    try {
      const termTail = (await readTerminalTail()).trim();
      if (termTail) {
        output = redactProcessText(termTail, PROCESS_DETAIL_OUTPUT_MAX_BYTES);
        outputSource = "终端最近输出";
        outputTruncated = termTail.length > PROCESS_DETAIL_OUTPUT_MAX_BYTES;
      }
    } catch {
      // Optional terminal tail fallback
    }
  }

  const safeStdioTargets = stdioTargets.map((st) => ({
    fd: st.fd,
    target: redactProcessText(st.target, MAX_TEXT),
  }));

  return {
    pid,
    ppid,
    name,
    command: fullCommand,
    ...(cwd ? { cwd } : {}),
    ...(parsedPs?.state ?? knownProcess?.state ? { state: parsedPs?.state ?? knownProcess?.state } : {}),
    ...(parsedPs?.elapsedSec ?? knownProcess?.elapsedSec !== undefined
      ? { elapsedSec: parsedPs?.elapsedSec ?? knownProcess?.elapsedSec }
      : {}),
    ...(startedAt ? { startedAt } : {}),
    ...(parsedPs?.cpuPct ?? knownProcess?.cpuPct !== undefined
      ? { cpuPct: parsedPs?.cpuPct ?? knownProcess?.cpuPct }
      : {}),
    ...(parsedPs?.rssKb ?? knownProcess?.rssKb !== undefined
      ? { rssKb: parsedPs?.rssKb ?? knownProcess?.rssKb }
      : {}),
    alive,
    ...(ports.length > 0 ? { ports } : {}),
    ...(children.length > 0 ? { children } : {}),
    ...(output ? { output, outputSource, outputTruncated } : {}),
    ...(safeStdioTargets.length > 0 ? { stdioTargets: safeStdioTargets } : {}),
    capturedAt,
  };
}
