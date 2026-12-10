import { useEffect, useMemo, useRef, useState } from "react";
import {
  CheckCircle2,
  ChevronDown,
  Circle,
  ExternalLink,
  Loader2,
  XCircle,
} from "lucide-react";
import type { Agent, ConvEvent } from "@herdr-pocket/protocol";
import { rpcCall } from "../lib/relay";
import { liveStore } from "../lib/store";
import {
  clientFallbackTodoStore,
  reconcileAgentTodoList,
  selectClientFallbackTodoForAgent,
  type AgentProcessInfo,
  type AgentRuntimeInfo,
  type AgentTodoItem,
  type AgentTodoList,
  type AgentTodoStatus,
  type AgentTodoSummary,
  type AgentWithRuntime,
} from "../lib/floatingDock";
import "../styles/runtime-dock.css";

export type {
  AgentProcessInfo,
  AgentRuntimeInfo,
  AgentTodoItem,
  AgentTodoList,
  AgentTodoStatus,
  AgentTodoSummary,
};

export const CHAT_RUNTIME_PIN_STORAGE_KEY = "herdr-pocket-chat-runtime-pin-v1";
const MAX_FALLBACK_TODO_ITEMS = 200;
const SECONDS_PER_MINUTE = 60;
const SECONDS_PER_HOUR = 3_600;
const KB_PER_MB = 1_024;
const KB_PER_GB = 1_024 * 1_024;
const DECIMAL_ROUND_FACTOR = 10;

const MARKDOWN_CHECKLIST_RE = /^\s*(?:[-*+]|\d+[.)])\s+\[([^\]]?)\]\s+(.+?)\s*$/;
const TASK_RESULT_ID_RE = /(?:task\s*#?|#)(\d+)\b/i;

export function summarizeTodoItems(items: readonly AgentTodoItem[]): AgentTodoSummary {
  let completed = 0;
  let inProgress = 0;
  let pending = 0;
  for (const item of items) {
    if (item.status === "completed") completed += 1;
    else if (item.status === "in_progress") inProgress += 1;
    else if (item.status === "pending") pending += 1;
  }
  return {
    total: items.length,
    completed,
    inProgress,
    pending,
  };
}

export function normalizeTodoStatus(raw: unknown): AgentTodoStatus {
  if (typeof raw !== "string") return "pending";
  const norm = raw.trim().toLowerCase().replace(/[\s-]+/g, "_");
  switch (norm) {
    case "completed":
    case "complete":
    case "done":
    case "finished":
    case "resolved":
    case "x":
      return "completed";
    case "in_progress":
    case "inprogress":
    case "active":
    case "running":
    case "working":
    case "started":
    case "doing":
      return "in_progress";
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

function normalizeToolName(rawName: string): string {
  const trimmed = rawName.trim();
  const tail = trimmed.split(/[.:/]|__/).pop() ?? trimmed;
  return tail.trim().toLowerCase().replace(/_/g, "");
}

function parseMaybeObject(input: unknown): Record<string, unknown> | unknown[] | null {
  if (input == null) return null;
  if (typeof input === "string") {
    const trimmed = input.trim();
    if (!trimmed) return null;
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (parsed && typeof parsed === "object") {
          return parsed as Record<string, unknown> | unknown[];
        }
      } catch {
        return null;
      }
    }
    return null;
  }
  if (typeof input === "object") {
    return input as Record<string, unknown> | unknown[];
  }
  return null;
}

const MAX_JSON_UNWRAP_DEPTH = 3;

/** Unwraps raw arrays or JSON-encoded array strings (e.g. Antigravity `update_steps` `{ steps: "[...]" }`). */
function parseMaybeArray(value: unknown): unknown[] | null {
  let cur: unknown = value;
  for (let depth = 0; depth < MAX_JSON_UNWRAP_DEPTH && typeof cur === "string"; depth += 1) {
    const trimmed = cur.trim();
    if (!trimmed || (trimmed[0] !== "[" && trimmed[0] !== '"')) return null;
    try {
      cur = JSON.parse(trimmed) as unknown;
    } catch {
      return null;
    }
  }
  return Array.isArray(cur) ? cur : null;
}

function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function parseMarkdownChecklist(rawMarkdown: string): AgentTodoItem[] {
  const lines = rawMarkdown.replace(/\r\n?/g, "\n").split("\n");
  const out: AgentTodoItem[] = [];
  for (const line of lines) {
    if (out.length >= MAX_FALLBACK_TODO_ITEMS) break;
    const match = MARKDOWN_CHECKLIST_RE.exec(line);
    if (!match) continue;
    const marker = (match[1] ?? "").trim().toLowerCase();
    const content = (match[2] ?? "").trim();
    if (!content) continue;
    let status: AgentTodoStatus = "pending";
    if (marker === "x") status = "completed";
    else if (marker === "-" || marker === "~" || marker === ">" || marker === "/") status = "in_progress";
    else if (marker === "!") status = "cancelled";
    out.push({
      id: `md-${out.length + 1}`,
      content,
      status,
    });
  }
  return out;
}

function parseStructuredTodoArray(rawList: unknown[]): AgentTodoItem[] {
  const out: AgentTodoItem[] = [];
  for (let i = 0; i < rawList.length && out.length < MAX_FALLBACK_TODO_ITEMS; i += 1) {
    const entry = rawList[i];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const rec = entry as Record<string, unknown>;
    const content =
      asNonEmptyString(rec.content) ??
      asNonEmptyString(rec.subject) ??
      asNonEmptyString(rec.step) ??
      asNonEmptyString(rec.description) ??
      asNonEmptyString(rec.text) ??
      asNonEmptyString(rec.title) ??
      asNonEmptyString(rec.task) ??
      asNonEmptyString(rec.name);
    if (!content) continue;
    const id =
      asNonEmptyString(rec.id) ??
      (typeof rec.id === "number" && Number.isSafeInteger(rec.id) ? String(rec.id) : undefined) ??
      asNonEmptyString(rec.taskId) ??
      (typeof rec.taskId === "number" && Number.isSafeInteger(rec.taskId) ? String(rec.taskId) : undefined) ??
      String(out.length + 1);
    const status = normalizeTodoStatus(
      rec.status ?? (rec.completed === true || rec.done === true ? "completed" : undefined),
    );
    const priority = asNonEmptyString(rec.priority);
    const activeForm = asNonEmptyString(rec.activeForm) ?? asNonEmptyString(rec.active_form);
    out.push({
      id,
      content,
      status,
      ...(priority ? { priority } : {}),
      ...(activeForm ? { activeForm } : {}),
    });
  }
  return out;
}

function extractTaskIdFromResult(output: string | undefined): string | undefined {
  if (!output) return undefined;
  const trimmed = output.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      const fromJson =
        asNonEmptyString(parsed.id) ??
        asNonEmptyString(parsed.taskId) ??
        (typeof parsed.id === "number" ? String(parsed.id) : undefined) ??
        (typeof parsed.taskId === "number" ? String(parsed.taskId) : undefined);
      if (fromJson) return fromJson;
    } catch {
      // fall through to regex match
    }
  }
  const m = /(?:Task\s*#|["'](?:id|taskId)["']\s*:\s*["']?)([\w-]+)/i.exec(trimmed) ?? TASK_RESULT_ID_RE.exec(trimmed);
  return m?.[1];
}

function extractOmpTodoItems(rec: Record<string, unknown>, startIndex = 0): AgentTodoItem[] {
  const rawRows: unknown[] = [];
  if (Array.isArray(rec.list)) {
    for (const entry of rec.list) {
      if (entry && typeof entry === "object" && !Array.isArray(entry)) {
        const phaseRec = entry as Record<string, unknown>;
        if (Array.isArray(phaseRec.items)) {
          rawRows.push(...phaseRec.items);
          continue;
        }
        if (Array.isArray(phaseRec.tasks)) {
          rawRows.push(...phaseRec.tasks);
          continue;
        }
      }
      rawRows.push(entry);
    }
  } else if (Array.isArray(rec.phases)) {
    for (const phase of rec.phases) {
      if (phase && typeof phase === "object" && !Array.isArray(phase)) {
        const phaseRec = phase as Record<string, unknown>;
        if (Array.isArray(phaseRec.tasks)) rawRows.push(...phaseRec.tasks);
        else if (Array.isArray(phaseRec.items)) rawRows.push(...phaseRec.items);
      }
    }
  } else {
    const flat = rec.items ?? rec.tasks ?? rec.todos;
    if (Array.isArray(flat)) {
      rawRows.push(...flat);
    } else if (typeof rec.item === "string" || typeof rec.task === "string") {
      rawRows.push(rec.item ?? rec.task);
    }
  }
  const out: AgentTodoItem[] = [];
  for (let i = 0; i < rawRows.length && out.length < MAX_FALLBACK_TODO_ITEMS; i += 1) {
    const entry = rawRows[i];
    if (typeof entry === "string") {
      const content = entry.trim();
      if (!content) continue;
      out.push({ id: String(startIndex + out.length + 1), content, status: "pending" });
      continue;
    }
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const row = entry as Record<string, unknown>;
    const content =
      asNonEmptyString(row.content) ??
      asNonEmptyString(row.subject) ??
      asNonEmptyString(row.step) ??
      asNonEmptyString(row.description) ??
      asNonEmptyString(row.text) ??
      asNonEmptyString(row.title) ??
      asNonEmptyString(row.task) ??
      asNonEmptyString(row.name);
    if (!content) continue;
    const id =
      asNonEmptyString(row.id) ??
      (typeof row.id === "number" && Number.isSafeInteger(row.id) ? String(row.id) : undefined) ??
      asNonEmptyString(row.taskId) ??
      (typeof row.taskId === "number" && Number.isSafeInteger(row.taskId) ? String(row.taskId) : undefined) ??
      String(startIndex + out.length + 1);
    const status = normalizeTodoStatus(row.status ?? (row.completed === true || row.done === true ? "completed" : undefined));
    const priority = asNonEmptyString(row.priority);
    const activeForm = asNonEmptyString(row.activeForm) ?? asNonEmptyString(row.active_form);
    out.push({
      id,
      content,
      status,
      ...(priority ? { priority } : {}),
      ...(activeForm ? { activeForm } : {}),
    });
  }
  return out;
}

function collectOmpTodoTargets(rec: Record<string, unknown>): string[] {
  const out: string[] = [];
  const push = (val: unknown) => {
    const s = asNonEmptyString(val) ?? (typeof val === "number" && Number.isSafeInteger(val) ? String(val) : undefined);
    if (s) out.push(s);
  };
  push(rec.task);
  push(rec.id);
  push(rec.taskId);
  push(rec.item);
  push(rec.content);
  for (const arr of [rec.tasks, rec.items]) {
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

function applyOmpTodoOpClient(current: readonly AgentTodoItem[], rec: Record<string, unknown>): AgentTodoItem[] | null {
  const rawOp = (asNonEmptyString(rec.op) ?? "").toLowerCase();
  const op = /([a-z_]+)$/.exec(rawOp)?.[1] ?? rawOp;
  if (op === "view" || op === "list") return null;
  if (op === "clear" || op === "reset") return [];
  if (
    op === "init" ||
    op === "plan" ||
    op === "set" ||
    op === "replace" ||
    (!op && (Array.isArray(rec.list) || Array.isArray(rec.phases) || Array.isArray(rec.items) || Array.isArray(rec.tasks) || Array.isArray(rec.todos)))
  ) {
    const hasContainer =
      Array.isArray(rec.list) || Array.isArray(rec.phases) || Array.isArray(rec.items) || Array.isArray(rec.tasks) || Array.isArray(rec.todos);
    const next = extractOmpTodoItems(rec, 0);
    return hasContainer || next.length > 0 ? next : null;
  }
  if (op === "append" || op === "add") {
    const added = extractOmpTodoItems(rec, current.length);
    if (!added.length) return null;
    const usedIds = new Set(current.map((t) => t.id));
    let seq = current.length + 1;
    const merged = current.slice();
    for (const row of added) {
      let id = row.id;
      while (usedIds.has(id)) id = String(seq++);
      usedIds.add(id);
      if (merged.length < MAX_FALLBACK_TODO_ITEMS) merged.push({ ...row, id });
    }
    return merged;
  }
  const targets = collectOmpTodoTargets(rec);
  if (!targets.length) return null;
  const targetSet = new Set(targets.map((t) => t.toLowerCase()));
  const matches = (t: AgentTodoItem) => targetSet.has(t.id.toLowerCase()) || targetSet.has(t.content.trim().toLowerCase());
  if (op === "rm" || op === "remove" || op === "delete") {
    return current.filter((t) => !matches(t));
  }
  let nextStatus: AgentTodoStatus | null = null;
  if (op === "done" || op === "complete" || op === "completed" || op === "finish") nextStatus = "completed";
  else if (op === "start" || op === "in_progress" || op === "begin") nextStatus = "in_progress";
  else if (op === "drop" || op === "cancel" || op === "skip" || op === "abandon") nextStatus = "cancelled";
  else if (op === "block" || op === "unblock" || op === "pending") nextStatus = "pending";
  else if (op === "update") nextStatus = rec.status !== undefined ? normalizeTodoStatus(rec.status) : null;
  else return null;

  let changed = false;
  const updated = current.map((t) => {
    if (!matches(t)) return t;
    changed = true;
    const nextContent =
      op === "update"
        ? (asNonEmptyString(rec.content) ?? asNonEmptyString(rec.subject) ?? asNonEmptyString(rec.title) ?? t.content)
        : t.content;
    return { ...t, content: nextContent, ...(nextStatus ? { status: nextStatus } : {}) };
  });
  return changed ? updated : null;
}

function upsertTodoItemInPlace(list: AgentTodoItem[], next: AgentTodoItem): AgentTodoItem[] {
  const idx = list.findIndex((it) => it.id === next.id);
  if (idx >= 0) {
    const out = list.slice();
    out[idx] = next;
    return out;
  }
  if (list.length >= MAX_FALLBACK_TODO_ITEMS) return list;
  return [...list, next];
}

/**
 * Extracts a normalized `AgentTodoList` from ChatUI `ConvEvent[]` across all major harnesses,
 * using the exact same unified ordered state machine as hostd `TodoProjection` so snapshots
 * (`TodoWrite`/`update_steps`/`update_plan`/`write_todos`/`update_todo_list`) and incremental
 * `TaskCreate`/`TaskUpdate` (including in-place edits and `status: "deleted"`) stay in 100% parity.
 */
export function extractClientFallbackTodoList(
  events: readonly ConvEvent[],
  harness: string,
  opts?: { preserveEmptyClear?: boolean },
): AgentTodoList | null {
  if (!Array.isArray(events) || events.length === 0) return null;

  const resultByCallId = new Map<string, { output: string; isError: boolean }>();
  for (const ev of events) {
    if (ev.kind === "tool_result" && ev.call_id && typeof ev.output === "string") {
      resultByCallId.set(ev.call_id, { output: ev.output, isError: Boolean(ev.is_error) });
    }
  }

  let currentItems: AgentTodoItem[] = [];
  let hasTodoState = false;
  let lastSource = "";
  let lastTs = 0;
  let nextTaskSeq = 1;

  for (let idx = 0; idx < events.length; idx += 1) {
    const ev = events[idx]!;
    if (ev.kind !== "tool_call" || ev.partial || ev.truncated) continue;
    const rawName = ev.name ?? "";
    const norm = normalizeToolName(rawName);
    const parsed = parseMaybeObject(ev.input);

    // 0. OMP (oh-my-pi) stateful `todo` tool (`init`/`plan`/`append`/`start`/`done`/`drop`/`rm`/`clear`/`view`)
    if (norm === "todo") {
      if (parsed && !Array.isArray(parsed)) {
        const nextItems = applyOmpTodoOpClient(currentItems, parsed as Record<string, unknown>);
        if (nextItems !== null) {
          currentItems = nextItems;
          hasTodoState = true;
          lastSource = rawName.trim() || "todo";
          lastTs = ev.ts || lastTs;
        }
      }
      continue;
    }

    // 1. Snapshot replacement tools: TodoWrite / update_plan / update_steps / write_todos / update_todo_list
    if (
      norm === "todowrite" ||
      norm === "updateplan" ||
      norm === "planupdate" ||
      norm === "updatesteps" ||
      norm === "writetodos" ||
      norm === "updatetodolist"
    ) {
      let nextItems: AgentTodoItem[] | null = null;
      if (norm === "updatetodolist") {
        if (typeof ev.input === "string" && !parsed) {
          nextItems = parseMarkdownChecklist(ev.input);
        } else if (parsed && !Array.isArray(parsed)) {
          const rec = parsed as Record<string, unknown>;
          const todosVal = rec.todos ?? rec.plan ?? rec.steps ?? rec.items;
          const asArr = parseMaybeArray(todosVal);
          if (asArr) {
            nextItems = parseStructuredTodoArray(asArr);
          } else if (typeof todosVal === "string") {
            nextItems = parseMarkdownChecklist(todosVal);
          }
        } else if (Array.isArray(parsed)) {
          nextItems = parseStructuredTodoArray(parsed);
        }
      } else {
        const rec = parsed && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
        const fieldVal =
          norm === "updateplan" || norm === "planupdate"
            ? (rec?.plan ?? rec?.todos ?? rec?.steps ?? rec?.items)
            : norm === "updatesteps"
              ? (rec?.steps ?? rec?.todos ?? rec?.plan ?? rec?.items)
              : (rec?.todos ?? rec?.plan ?? rec?.steps ?? rec?.items);
        const arr = parseMaybeArray(parsed) ?? parseMaybeArray(fieldVal);
        if (arr) {
          const parsedItems = parseStructuredTodoArray(arr);
          if (arr.length === 0 || parsedItems.length > 0) {
            nextItems = parsedItems;
          }
        }
      }
      if (nextItems !== null) {
        currentItems = nextItems;
        hasTodoState = true;
        lastSource =
          norm === "updateplan" || norm === "planupdate"
            ? "update_plan"
            : norm === "updatesteps"
              ? "update_steps"
              : norm === "writetodos"
                ? "write_todos"
                : norm === "updatetodolist"
                  ? "update_todo_list"
                  : rawName.trim() || "TodoWrite";
        lastTs = ev.ts || lastTs;
      }
      continue;
    }

    // 2. Claude Code incremental TaskCreate / task_create
    if (norm === "taskcreate") {
      if (!parsed || Array.isArray(parsed)) continue;
      const rec = parsed as Record<string, unknown>;
      const content =
        asNonEmptyString(rec.subject) ??
        asNonEmptyString(rec.title) ??
        asNonEmptyString(rec.content) ??
        asNonEmptyString(rec.description);
      if (!content) continue;
      const explicitId =
        asNonEmptyString(rec.id) ??
        asNonEmptyString(rec.taskId) ??
        (typeof rec.id === "number" ? String(rec.id) : undefined) ??
        (typeof rec.taskId === "number" ? String(rec.taskId) : undefined);
      const resEntry = ev.call_id ? resultByCallId.get(ev.call_id) : undefined;
      if (!explicitId && resEntry?.isError) continue;
      const resultId = resEntry ? extractTaskIdFromResult(resEntry.output) : undefined;
      if (!explicitId && resEntry && !resultId) continue;
      const id = explicitId ?? resultId ?? String(nextTaskSeq);
      const numericId = Number.parseInt(id, 10);
      if (Number.isFinite(numericId) && numericId >= nextTaskSeq) {
        nextTaskSeq = numericId + 1;
      } else {
        nextTaskSeq += 1;
      }
      const priority = asNonEmptyString(rec.priority);
      const activeForm = asNonEmptyString(rec.activeForm) ?? asNonEmptyString(rec.active_form);
      const status = rec.status !== undefined ? normalizeTodoStatus(rec.status) : "pending";
      currentItems = upsertTodoItemInPlace(currentItems, {
        id,
        content,
        status,
        ...(priority ? { priority } : {}),
        ...(activeForm ? { activeForm } : {}),
      });
      hasTodoState = true;
      lastTs = ev.ts || lastTs;
      lastSource = rawName.trim() || "TaskCreate";
      continue;
    }

    // 3. Claude Code incremental TaskUpdate / task_update
    if (norm === "taskupdate") {
      if (!parsed || Array.isArray(parsed)) continue;
      const rec = parsed as Record<string, unknown>;
      const id =
        asNonEmptyString(rec.taskId) ??
        asNonEmptyString(rec.id) ??
        (typeof rec.taskId === "number" ? String(rec.taskId) : undefined) ??
        (typeof rec.id === "number" ? String(rec.id) : undefined);
      if (!id) continue;
      const rawStatus = asNonEmptyString(rec.status)?.toLowerCase();
      if (rawStatus === "deleted" || rawStatus === "delete" || rawStatus === "removed") {
        currentItems = currentItems.filter((it) => it.id !== id);
        hasTodoState = true;
        lastTs = ev.ts || lastTs;
        lastSource = rawName.trim() || "TaskUpdate";
        continue;
      }
      const prev = currentItems.find((it) => it.id === id);
      const nextContent =
        asNonEmptyString(rec.subject) ??
        asNonEmptyString(rec.title) ??
        asNonEmptyString(rec.content) ??
        prev?.content;
      if (!nextContent) continue;
      const nextStatus = rawStatus ? normalizeTodoStatus(rawStatus) : (prev?.status ?? "pending");
      const nextPriority = asNonEmptyString(rec.priority) ?? prev?.priority;
      const nextActiveForm = asNonEmptyString(rec.activeForm) ?? asNonEmptyString(rec.active_form) ?? prev?.activeForm;
      currentItems = upsertTodoItemInPlace(currentItems, {
        id,
        content: nextContent,
        status: nextStatus,
        ...(nextPriority ? { priority: nextPriority } : {}),
        ...(nextActiveForm ? { activeForm: nextActiveForm } : {}),
      });
      hasTodoState = true;
      lastTs = ev.ts || lastTs;
      lastSource = rawName.trim() || "TaskUpdate";
    }
  }

  if (!hasTodoState) return null;
  if (currentItems.length === 0 && !(opts?.preserveEmptyClear && lastTs > 0)) return null;

  return {
    items: currentItems,
    source: lastSource || "TodoWrite",
    harness: harness || "unknown",
    updatedAt: lastTs,
    summary: summarizeTodoItems(currentItems),
  };
}

// ---------------------------------------------------------------------------
// Shared Display Formatting Helpers
// ---------------------------------------------------------------------------

export function formatProcessElapsed(elapsedSec?: number): string | null {
  if (typeof elapsedSec !== "number" || !Number.isFinite(elapsedSec) || elapsedSec < 0) return null;
  const total = Math.floor(elapsedSec);
  if (total < SECONDS_PER_MINUTE) return `${total}s`;
  if (total < SECONDS_PER_HOUR) {
    const mins = Math.floor(total / SECONDS_PER_MINUTE);
    const secs = total % SECONDS_PER_MINUTE;
    return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
  }
  const hrs = Math.floor(total / SECONDS_PER_HOUR);
  const mins = Math.floor((total % SECONDS_PER_HOUR) / SECONDS_PER_MINUTE);
  return mins > 0 ? `${hrs}h ${mins}m` : `${hrs}h`;
}

export function formatProcessRss(rssKb?: number): string | null {
  if (typeof rssKb !== "number" || !Number.isFinite(rssKb) || rssKb <= 0) return null;
  if (rssKb >= KB_PER_GB) {
    const gb = Math.round((rssKb / KB_PER_GB) * DECIMAL_ROUND_FACTOR) / DECIMAL_ROUND_FACTOR;
    return `${gb} GB`;
  }
  if (rssKb >= KB_PER_MB) {
    return `${Math.round(rssKb / KB_PER_MB)} MB`;
  }
  return `${Math.round(rssKb)} KB`;
}

export function formatProcessCpu(cpuPct?: number): string | null {
  if (typeof cpuPct !== "number" || !Number.isFinite(cpuPct) || cpuPct < 0) return null;
  const rounded = Math.round(cpuPct * DECIMAL_ROUND_FACTOR) / DECIMAL_ROUND_FACTOR;
  return `${rounded}%`;
}

export const RADIAL_RING_RADIUS = 5.6;
export const RADIAL_RING_CIRCUMFERENCE = Number((2 * Math.PI * RADIAL_RING_RADIUS).toFixed(2));
const RADIAL_RING_INDETERMINATE_DASH = "10.5 25";
const RADIAL_RING_MIN_VISIBLE_PCT = 6;
const RADIAL_RING_LIVE_MIN_VISIBLE_PCT = 10;
const RADIAL_RING_LIVE_MAX_PCT = 85;

/**
 * Compact SVG radial progress ring rendered directly to the LEFT of `N/M` task counters.
 * Uses a SINGLE cohesive arc per state (never a fixed arc colliding with a separate moving piece):
 * - Live (`0/N` indeterminate): one clean ~30% orbital spinner arc rotating smoothly around `(50%, 50%)`.
 * - Live partial (`k/N`, e.g. `1/6` = 17%, `2/5` = 40%): one unified proportional blue sweep arc
 *   (honest completion ratio, floored only at 10% for tiny fractions like 1/20) rotating smoothly
 *   around the exact `(50%, 50%)` square SVG center via `rt-radial-spin-layer rt-radial-orbit rt-pin-spin`.
 * - All done (`N/N`): calm static mint ring + checkmark (zero motion).
 * - Paused/pending (`!live && !done`): calm static determinate arc from 12 o'clock clockwise.
 */
export function RadialTodoRing({
  size = 14,
  pct,
  live,
  done,
  indeterminate,
  arcClassName,
  className,
}: {
  size?: number;
  pct: number;
  live: boolean;
  done: boolean;
  indeterminate?: boolean;
  arcClassName?: string;
  className?: string;
}) {
  const clampedPct = Math.max(0, Math.min(100, pct));
  const visiblePct = done ? 100 : clampedPct > 0 ? Math.max(RADIAL_RING_MIN_VISIBLE_PCT, clampedPct) : 0;
  const dashOffset = Number((RADIAL_RING_CIRCUMFERENCE * (1 - visiblePct / 100)).toFixed(2));
  const toneCls = done ? " is-done" : live ? " is-live" : "";
  const indetCls = indeterminate ? " is-indeterminate" : "";
  const arcExtra = arcClassName ? ` ${arcClassName}` : "";
  const isOrbiting = live && !done;
  const liveSweepPct = Math.max(RADIAL_RING_LIVE_MIN_VISIBLE_PCT, Math.min(RADIAL_RING_LIVE_MAX_PCT, clampedPct));
  const liveArcLen = Number(((RADIAL_RING_CIRCUMFERENCE * liveSweepPct) / 100).toFixed(2));
  const liveGapLen = Number((RADIAL_RING_CIRCUMFERENCE - liveArcLen + 1).toFixed(2));
  const liveDashArray = indeterminate ? RADIAL_RING_INDETERMINATE_DASH : `${liveArcLen} ${liveGapLen}`;

  return (
    <span
      className={`rt-radial-ring${toneCls}${indetCls}${className ? ` ${className}` : ""}`}
      style={{ width: size, height: size }}
      aria-hidden
    >
      <svg className="rt-radial-svg" viewBox="0 0 16 16" width={size} height={size}>
        <circle className="rt-radial-track" cx="8" cy="8" r={RADIAL_RING_RADIUS} />
        {!isOrbiting ? (
          <circle
            className={`rt-radial-arc${toneCls}${arcExtra}`}
            cx="8"
            cy="8"
            r={RADIAL_RING_RADIUS}
            transform="rotate(-90 8 8)"
            strokeDasharray={RADIAL_RING_CIRCUMFERENCE}
            strokeDashoffset={dashOffset}
          />
        ) : null}
        {done ? (
          <path
            className="rt-radial-check"
            d="M5.4 8.2L7.25 10.05L10.7 6.3"
            fill="none"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        ) : null}
      </svg>
      {isOrbiting ? (
        <svg
          className={`rt-radial-spin-layer rt-radial-orbit rt-pin-spin${toneCls}${indetCls}`}
          viewBox="0 0 16 16"
          width={size}
          height={size}
        >
          <circle
            className={`rt-radial-arc${toneCls}${indetCls}${arcExtra}`}
            cx="8"
            cy="8"
            r={RADIAL_RING_RADIUS}
            strokeDasharray={liveDashArray}
            strokeDashoffset={0}
          />
        </svg>
      ) : null}
    </span>
  );
}

export function renderTodoStatusIcon(status: AgentTodoStatus) {
  switch (status) {
    case "completed":
      return <CheckCircle2 size={14} className="rt-todo-ic is-done" aria-hidden />;
    case "in_progress":
      return <Loader2 size={14} className="rt-todo-ic is-active rt-pin-spin spin" aria-hidden />;
    case "cancelled":
      return <XCircle size={14} className="rt-todo-ic is-cancelled" aria-hidden />;
    default:
      return <Circle size={14} className="rt-todo-ic is-pending" aria-hidden />;
  }
}

// ---------------------------------------------------------------------------
// Per-Agent Pin Bar Expand Persistence
// ---------------------------------------------------------------------------

function readPinExpandedMap(): Record<string, boolean> {
  if (typeof sessionStorage === "undefined") return {};
  try {
    const raw = sessionStorage.getItem(CHAT_RUNTIME_PIN_STORAGE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, boolean> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === "boolean") out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

export function readPinBarExpanded(agentKey: string): boolean {
  return Boolean(readPinExpandedMap()[agentKey]);
}

export function writePinBarExpanded(agentKey: string, expanded: boolean): void {
  if (typeof sessionStorage === "undefined") return;
  try {
    const next = readPinExpandedMap();
    next[agentKey] = expanded;
    sessionStorage.setItem(CHAT_RUNTIME_PIN_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // ignore storage errors
  }
}

// ---------------------------------------------------------------------------
// ChatRuntimePinBar Component
// ---------------------------------------------------------------------------

export type ChatRuntimePinTab = "todos" | "processes";

/**
 * Ready-to-mount 1-line (`28px`) collapsible runtime bar for ChatUI showing live
 * Agent Todo progress and active running child processes with zero emoji and full
 * Light/Dark design-token compliance.
 */
const RUNTIME_PIN_FETCH_TIMEOUT_MS = 8_000;
const DRAWER_OPEN_SETTLE_MS = 260;
const DRAWER_CLOSE_SETTLE_MS = 200;

export type PinBarRuntimeFetchReason = "revision" | "bootstrap_todo" | null;

/**
 * Decides whether `ChatRuntimePinBar` should issue an `agent.runtime` RPC:
 * - Never fetches while the hosting tab is hidden (`visible === false`) or the host is offline.
 * - Re-fetches on `runtimeRevision` bumps only when hostd omitted inline `agent.runtime` (large-fleet budget).
 * - Otherwise runs at most ONE todo-history bootstrap fetch per `(agentKey, sessionKey)` when `todoList` is
 *   still absent, preventing hidden-tab and per-tick `agent.runtime` RPC storms.
 */
export function shouldFetchPinBarRuntime(input: {
  visible: boolean;
  hostOnline: boolean;
  hasSnapshotRuntime: boolean;
  hasSnapshotTodoList: boolean;
  runtimeRevision: number | undefined;
  sessionKey: string | undefined;
  isShell: boolean;
  bootstrappedTodoScope: string | null;
  currentScope: string;
}): PinBarRuntimeFetchReason {
  if (!input.visible || !input.hostOnline) return null;
  if (!input.hasSnapshotRuntime && input.runtimeRevision !== undefined) {
    return "revision";
  }
  if (
    !input.hasSnapshotTodoList &&
    Boolean(input.sessionKey) &&
    !input.isShell &&
    input.bootstrappedTodoScope !== input.currentScope
  ) {
    return "bootstrap_todo";
  }
  return null;
}

export function ChatRuntimePinBar({
  agent,
  fallbackTodoList,
  onOpenInspector,
  defaultExpanded,
  visible = true,
}: {
  agent: Agent;
  fallbackTodoList?: AgentTodoList | null;
  onOpenInspector?: (tab: ChatRuntimePinTab) => void;
  defaultExpanded?: boolean;
  visible?: boolean;
}) {
  const snapshotRuntime = (agent as AgentWithRuntime).runtime;
  const runtimeRevision = (agent as Agent & { runtimeRevision?: number }).runtimeRevision;
  const [fetchedRuntime, setFetchedRuntime] = useState<AgentRuntimeInfo | null>(null);
  const hostOnline = liveStore.use((s) => Boolean(s.devices[agent.deviceId]?.online));
  const exitedToShell = Boolean((agent as Agent & { exitedToShell?: boolean }).exitedToShell);
  const storeFallbackTodo = clientFallbackTodoStore.use((s) =>
    selectClientFallbackTodoForAgent(s, agent.key, agent.sessionKey, {
      harness: agent.harness,
      isShell: Boolean(agent.isShell),
      exitedToShell,
    }),
  );
  const runtimeScope = `${agent.key}\u0000${agent.sessionKey ?? ""}`;
  const bootstrappedTodoScopeRef = useRef<string | null>(null);
  const lastFetchedRevisionRef = useRef<string | null>(null);

  useEffect(() => {
    setFetchedRuntime(null);
    bootstrappedTodoScopeRef.current = null;
    lastFetchedRevisionRef.current = null;
  }, [agent.key, agent.sessionKey]);

  const fetchReason = shouldFetchPinBarRuntime({
    visible,
    hostOnline,
    hasSnapshotRuntime: Boolean(snapshotRuntime),
    hasSnapshotTodoList: Boolean(snapshotRuntime?.todoList),
    runtimeRevision,
    sessionKey: agent.sessionKey,
    isShell: Boolean(agent.isShell),
    bootstrappedTodoScope: bootstrappedTodoScopeRef.current,
    currentScope: runtimeScope,
  });

  useEffect(() => {
    // Under large-fleet snapshot pressure, hostd omits inline `agent.runtime` and bumps `runtimeRevision`;
    // also fetch at most once per visible session when inline `todoList` is still absent so hostd registers
    // `runtimeDemand` and seeds historical todos without flooding background tabs or re-firing on process ticks.
    if (!fetchReason) return;
    const revKey = `${runtimeScope}\u0000${runtimeRevision ?? ""}`;
    if (fetchReason === "revision" && lastFetchedRevisionRef.current === revKey) return;
    if (fetchReason === "bootstrap_todo") {
      bootstrappedTodoScopeRef.current = runtimeScope;
    } else {
      lastFetchedRevisionRef.current = revKey;
    }
    let alive = true;
    void rpcCall(agent.deviceId, "agent.runtime", { agent: agent.key }, RUNTIME_PIN_FETCH_TIMEOUT_MS)
      .then((res) => {
        if (alive && res) setFetchedRuntime(res);
      })
      .catch(() => {
        if (alive && fetchReason === "bootstrap_todo" && bootstrappedTodoScopeRef.current === runtimeScope) {
          bootstrappedTodoScopeRef.current = null;
        }
      });
    return () => {
      alive = false;
    };
  }, [agent.deviceId, agent.key, fetchReason, runtimeRevision, runtimeScope]);

  const todoList = useMemo(
    () =>
      reconcileAgentTodoList(
        snapshotRuntime?.todoList,
        fetchedRuntime?.todoList,
        fallbackTodoList,
        storeFallbackTodo,
      ),
    [fallbackTodoList, fetchedRuntime?.todoList, snapshotRuntime?.todoList, storeFallbackTodo],
  );

  const hasTodos = Boolean(todoList && todoList.items.length > 0);

  const [expanded, setExpanded] = useState<boolean>(() =>
    defaultExpanded !== undefined ? defaultExpanded : readPinBarExpanded(agent.key),
  );
  type DrawerPhase = "closed" | "opening" | "open" | "closing";
  const [drawerPhase, setDrawerPhase] = useState<DrawerPhase>(() =>
    (defaultExpanded !== undefined ? defaultExpanded : readPinBarExpanded(agent.key)) ? "open" : "closed",
  );
  const drawerRef = useRef<HTMLDivElement | null>(null);
  const drawerSettleTimerRef = useRef<number | null>(null);

  const clearDrawerSettleTimer = () => {
    if (drawerSettleTimerRef.current !== null) {
      window.clearTimeout(drawerSettleTimerRef.current);
      drawerSettleTimerRef.current = null;
    }
  };

  useEffect(() => {
    clearDrawerSettleTimer();
    const nextExpanded = defaultExpanded !== undefined ? defaultExpanded : readPinBarExpanded(agent.key);
    setExpanded(nextExpanded);
    setDrawerPhase(nextExpanded ? "open" : "closed");
  }, [agent.key, defaultExpanded]);

  useEffect(() => () => clearDrawerSettleTimer(), []);

  useEffect(() => {
    if (drawerPhase !== "opening" && drawerPhase !== "open") return;
    const drawer = drawerRef.current;
    if (!drawer || drawer.scrollHeight <= drawer.clientHeight + 2) return;
    const activeRow = drawer.querySelector<HTMLElement>(".rt-pin-todo-row.is-active");
    if (activeRow && typeof activeRow.scrollIntoView === "function") {
      activeRow.scrollIntoView({ block: "nearest" });
    }
  }, [drawerPhase, todoList]);

  const activeTodoHeadline = useMemo(() => {
    if (!todoList || todoList.items.length === 0) return "";
    const inProgress = todoList.items.find((it) => it.status === "in_progress");
    if (inProgress) return inProgress.activeForm || inProgress.content;
    const pending = todoList.items.find((it) => it.status === "pending");
    if (pending) return pending.content;
    return "全部完成";
  }, [todoList]);

  const completed = todoList?.summary.completed ?? 0;
  const total = todoList?.summary.total ?? 0;
  const inProgressCount = todoList?.summary.inProgress ?? 0;
  const pendingCount = todoList?.summary.pending ?? 0;
  const activeTotal = completed + inProgressCount + pendingCount;
  const allTodosDone = hasTodos && pendingCount === 0 && inProgressCount === 0;
  const isLiveRunning = inProgressCount > 0;
  const isIndeterminateProgress = hasTodos && completed === 0 && isLiveRunning;
  const pct = allTodosDone
    ? 100
    : activeTotal > 0
      ? Math.min(100, Math.round((completed / activeTotal) * 100))
      : 0;
  const countSignature = `${completed}/${total}`;
  const headlineSignature = `${countSignature}:${activeTodoHeadline}`;

  // Animate roll transitions only on genuine live updates after initial mount (never flash on cold tab mount).
  const rollBaselineRef = useRef<{
    agentKey: string;
    count: string;
    headline: string;
    countChanged: boolean;
    headlineChanged: boolean;
  }>({
    agentKey: agent.key,
    count: countSignature,
    headline: headlineSignature,
    countChanged: false,
    headlineChanged: false,
  });
  if (rollBaselineRef.current.agentKey !== agent.key) {
    rollBaselineRef.current = {
      agentKey: agent.key,
      count: countSignature,
      headline: headlineSignature,
      countChanged: false,
      headlineChanged: false,
    };
  } else {
    if (rollBaselineRef.current.count !== countSignature) {
      rollBaselineRef.current.count = countSignature;
      rollBaselineRef.current.countChanged = true;
    }
    if (rollBaselineRef.current.headline !== headlineSignature) {
      rollBaselineRef.current.headline = headlineSignature;
      rollBaselineRef.current.headlineChanged = true;
    }
  }
  const shouldRollCount = rollBaselineRef.current.countChanged;
  const shouldRollHeadline = rollBaselineRef.current.headlineChanged;

  // Bottom tray is strictly dedicated to the live task checklist; running processes live in the top rail.
  if (!hasTodos || !todoList) return null;

  const toggleExpanded = () => {
    clearDrawerSettleTimer();
    const next = !expanded;
    setExpanded(next);
    writePinBarExpanded(agent.key, next);
    const reducedMotion =
      typeof window !== "undefined" &&
      Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches);
    if (next) {
      if (reducedMotion) {
        setDrawerPhase("open");
      } else {
        setDrawerPhase("opening");
        drawerSettleTimerRef.current = window.setTimeout(() => {
          drawerSettleTimerRef.current = null;
          setDrawerPhase((cur) => (cur === "opening" ? "open" : cur));
        }, DRAWER_OPEN_SETTLE_MS);
      }
    } else if (reducedMotion) {
      setDrawerPhase("closed");
    } else {
      setDrawerPhase("closing");
      drawerSettleTimerRef.current = window.setTimeout(() => {
        drawerSettleTimerRef.current = null;
        setDrawerPhase((cur) => (cur === "closing" ? "closed" : cur));
      }, DRAWER_CLOSE_SETTLE_MS);
    }
  };

  const showDrawer = drawerPhase !== "closed";
  const progressToneClass = allTodosDone ? " is-done" : isLiveRunning ? " is-live" : "";
  const progressIndeterminateClass = isIndeterminateProgress ? " is-indeterminate" : "";

  return (
    <section
      className={`rt-pin-wrap${expanded ? " is-expanded" : ""}${allTodosDone ? " is-all-done" : ""}${isLiveRunning ? " is-live" : ""}`}
      aria-label="实例任务清单状态条"
      data-testid="chat-runtime-pin-bar"
    >
      <div className="rt-pin-bar">
        <button
          type="button"
          className="rt-pin-trigger"
          aria-expanded={expanded}
          onClick={toggleExpanded}
          title={expanded ? "收起任务清单" : "展开查看完整任务清单"}
        >
          <span className={`rt-pin-pill is-todo${isLiveRunning ? " is-live" : allTodosDone ? " is-done" : ""}`}>
            <RadialTodoRing
              size={14}
              pct={pct}
              live={isLiveRunning}
              done={allTodosDone}
              indeterminate={isIndeterminateProgress}
            />
            <span className="rt-pin-label">任务</span>
            <span className="rt-pin-roll-viewport mono num">
              <span key={countSignature} className={`rt-pin-roll-item${shouldRollCount ? " is-rolling" : ""}`}>
                {countSignature}
              </span>
            </span>
          </span>
          {activeTodoHeadline ? (
            <>
              <span className="rt-pin-sep" aria-hidden>
                ·
              </span>
              <span className="rt-pin-active rt-pin-roll-viewport" title={activeTodoHeadline}>
                <span key={headlineSignature} className={`rt-pin-roll-item${shouldRollHeadline ? " is-rolling" : ""} truncate`}>
                  {activeTodoHeadline}
                </span>
              </span>
            </>
          ) : null}

          <ChevronDown size={13} className={`rt-pin-chev${expanded ? " is-expanded" : ""}`} aria-hidden />
        </button>

        {onOpenInspector ? (
          <div className="rt-pin-actions">
            <button
              type="button"
              className="rt-pin-open-btn"
              title="在实例检查器中打开任务清单"
              aria-label="在实例检查器中打开任务清单"
              onClick={() => onOpenInspector("todos")}
            >
              <ExternalLink size={11} aria-hidden />
            </button>
          </div>
        ) : null}

        {!expanded ? (
          <span className="rt-pin-sr-meter" aria-hidden>
            <span
              className={`rt-pin-bar-progress-fill${progressToneClass}${progressIndeterminateClass}`}
              style={isIndeterminateProgress ? undefined : { width: `${pct}%` }}
            />
          </span>
        ) : null}
      </div>

      {showDrawer ? (
        <div
          ref={drawerRef}
          className={`rt-pin-drawer${drawerPhase === "opening" ? " is-opening" : drawerPhase === "closing" ? " is-closing" : ""}`}
          data-testid="chat-runtime-pin-drawer"
          onAnimationEnd={(e) => {
            if (e.target !== e.currentTarget) return;
            clearDrawerSettleTimer();
            if (drawerPhase === "opening") setDrawerPhase("open");
            else if (drawerPhase === "closing") setDrawerPhase("closed");
          }}
        >
          <div className="rt-pin-drawer-head">
            <div className="rt-pin-tabs">
              <div
                className={`rt-pin-tab is-todo is-active${isLiveRunning ? " is-live" : allTodosDone ? " is-done" : ""}`}
                title={todoList.source ? `任务清单（来源 ${todoList.source}）` : "任务清单"}
              >
                <span className={`rt-pin-progress-rail${progressToneClass}${progressIndeterminateClass}`} aria-hidden>
                  <RadialTodoRing
                    size={13}
                    pct={pct}
                    live={isLiveRunning}
                    done={allTodosDone}
                    indeterminate={isIndeterminateProgress}
                  />
                  <span className="rt-pin-sr-meter">
                    <span
                      className={`rt-pin-progress-fill${progressToneClass}${progressIndeterminateClass}`}
                      style={isIndeterminateProgress ? undefined : { width: `${pct}%` }}
                    />
                  </span>
                </span>
                <span>任务清单</span>
                <span className="rt-pin-tab-count mono num">
                  {completed}/{total}
                </span>
              </div>
            </div>
            <div className="rt-pin-drawer-meta">
              {onOpenInspector ? (
                <button
                  type="button"
                  className="rt-pin-inspect-link"
                  title="在实例检查器中打开详细视图"
                  onClick={() => onOpenInspector("todos")}
                >
                  <ExternalLink size={11} aria-hidden />
                  <span>详细</span>
                </button>
              ) : null}
            </div>
          </div>

          <div className="rt-pin-list" role="list" aria-label="任务清单">
            {todoList.items.map((item) => (
              <div
                key={item.id}
                role="listitem"
                className={`rt-pin-todo-row${
                  item.status === "completed"
                    ? " is-done"
                    : item.status === "in_progress"
                      ? " is-active"
                      : item.status === "cancelled"
                        ? " is-cancelled"
                        : ""
                }`}
              >
                {renderTodoStatusIcon(item.status)}
                <div className="rt-todo-copy">
                  <span className="rt-todo-text">{item.content}</span>
                  {item.status === "in_progress" && item.activeForm && item.activeForm !== item.content ? (
                    <span className="rt-todo-active-form truncate" title={item.activeForm}>
                      {item.activeForm}
                    </span>
                  ) : null}
                </div>
                {item.priority ? (
                  <span
                    className={`rt-todo-priority mono${
                      /^high|p0|p1|urgent$/i.test(item.priority) ? " is-high" : ""
                    }`}
                  >
                    {item.priority}
                  </span>
                ) : null}
              </div>
            ))}
          </div>
        </div>
      ) : null}
    </section>
  );
}
