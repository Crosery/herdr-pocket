import { useEffect, useMemo, useState } from "react";
import {
  Activity,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Circle,
  ExternalLink,
  Loader2,
  XCircle,
} from "lucide-react";
import type { Agent, ConvEvent } from "@herdr-pocket/protocol";
import { rpcCall } from "../lib/relay";
import { liveStore } from "../lib/store";
import { requestOpenProcessDetail } from "./ProcessDetailModal";
import {
  clientFallbackTodoStore,
  reconcileAgentTodoList,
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
      return "in_progress";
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
  const tail = trimmed.split(/[:.]|__/).pop() ?? trimmed;
  return tail.trim().toLowerCase();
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

function parseStructuredTodoArray(rawList: unknown[], idPrefix: string): AgentTodoItem[] {
  const out: AgentTodoItem[] = [];
  for (let i = 0; i < rawList.length && out.length < MAX_FALLBACK_TODO_ITEMS; i += 1) {
    const entry = rawList[i];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const rec = entry as Record<string, unknown>;
    const content =
      asNonEmptyString(rec.content) ??
      asNonEmptyString(rec.title) ??
      asNonEmptyString(rec.step) ??
      asNonEmptyString(rec.description) ??
      asNonEmptyString(rec.subject) ??
      asNonEmptyString(rec.task) ??
      asNonEmptyString(rec.text);
    if (!content) continue;
    const id =
      asNonEmptyString(rec.id) ??
      (typeof rec.id === "number" ? String(rec.id) : undefined) ??
      asNonEmptyString(rec.taskId) ??
      `${idPrefix}-${out.length + 1}`;
    const status = normalizeTodoStatus(rec.status ?? (rec.done === true ? "completed" : undefined));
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
  const m = TASK_RESULT_ID_RE.exec(trimmed);
  return m?.[1];
}

/**
 * Extracts a normalized `AgentTodoList` from ChatUI `ConvEvent[]` across all major harnesses:
 * - Claude Code `TodoWrite` / `todo_write` and incremental `TaskCreate` / `TaskUpdate`
 * - OpenCode `todowrite`
 * - Codex `update_plan`
 * - Antigravity `update_steps`
 * - Gemini CLI `write_todos`
 * - Cline / Roo Code Markdown `update_todo_list`
 */
export function extractClientFallbackTodoList(
  events: readonly ConvEvent[],
  harness: string,
): AgentTodoList | null {
  if (!Array.isArray(events) || events.length === 0) return null;

  const resultByCallId = new Map<string, string>();
  for (const ev of events) {
    if (ev.kind === "tool_result" && ev.call_id && typeof ev.output === "string") {
      resultByCallId.set(ev.call_id, ev.output);
    }
  }

  let latestSnapshot: { items: AgentTodoItem[]; source: string; updatedAt: number; seq: number } | null = null;
  const taskMap = new Map<string, AgentTodoItem>();
  let taskOrder: string[] = [];
  let nextTaskSeq = 1;
  let lastTaskSeq = -1;
  let lastTaskTs = 0;
  let lastTaskSource = "TaskCreate";

  for (let idx = 0; idx < events.length; idx += 1) {
    const ev = events[idx]!;
    if (ev.kind !== "tool_call") continue;
    const rawName = ev.name ?? "";
    const norm = normalizeToolName(rawName);
    const parsed = parseMaybeObject(ev.input);

    // 1. Claude Code TodoWrite / todo_write / OpenCode todowrite
    if (norm === "todowrite" || norm === "todo_write") {
      const arr =
        parseMaybeArray(parsed) ??
        (parsed && !Array.isArray(parsed) ? parseMaybeArray((parsed as Record<string, unknown>).todos) : null);
      if (arr) {
        const items = parseStructuredTodoArray(arr, "todo");
        latestSnapshot = {
          items,
          source: rawName.trim() || "TodoWrite",
          updatedAt: ev.ts || 0,
          seq: idx,
        };
      }
      continue;
    }

    // 2. Codex update_plan
    if (norm === "update_plan") {
      const arr =
        parseMaybeArray(parsed) ??
        (parsed && !Array.isArray(parsed) ? parseMaybeArray((parsed as Record<string, unknown>).plan) : null);
      if (arr) {
        const items = parseStructuredTodoArray(arr, "plan");
        latestSnapshot = {
          items,
          source: "update_plan",
          updatedAt: ev.ts || 0,
          seq: idx,
        };
      }
      continue;
    }

    // 3. Antigravity update_steps (steps may arrive as an array or a JSON-encoded string)
    if (norm === "update_steps") {
      const arr =
        parseMaybeArray(parsed) ??
        (parsed && !Array.isArray(parsed) ? parseMaybeArray((parsed as Record<string, unknown>).steps) : null);
      if (arr) {
        const items = parseStructuredTodoArray(arr, "step");
        latestSnapshot = {
          items,
          source: "update_steps",
          updatedAt: ev.ts || 0,
          seq: idx,
        };
      }
      continue;
    }

    // 4. Gemini CLI write_todos
    if (norm === "write_todos") {
      const arr =
        parseMaybeArray(parsed) ??
        (parsed && !Array.isArray(parsed) ? parseMaybeArray((parsed as Record<string, unknown>).todos) : null);
      if (arr) {
        const items = parseStructuredTodoArray(arr, "gemini");
        latestSnapshot = {
          items,
          source: "write_todos",
          updatedAt: ev.ts || 0,
          seq: idx,
        };
      }
      continue;
    }

    // 5. Cline / Roo Code update_todo_list (Markdown string OR array / JSON-encoded array)
    if (norm === "update_todo_list") {
      let items: AgentTodoItem[] | null = null;
      if (typeof ev.input === "string" && !parsed) {
        items = parseMarkdownChecklist(ev.input);
      } else if (parsed && !Array.isArray(parsed)) {
        const todosVal = (parsed as Record<string, unknown>).todos;
        const asArr = parseMaybeArray(todosVal);
        if (asArr) {
          items = parseStructuredTodoArray(asArr, "todo");
        } else if (typeof todosVal === "string") {
          items = parseMarkdownChecklist(todosVal);
        }
      } else if (Array.isArray(parsed)) {
        items = parseStructuredTodoArray(parsed, "todo");
      }
      if (items) {
        latestSnapshot = {
          items,
          source: "update_todo_list",
          updatedAt: ev.ts || 0,
          seq: idx,
        };
      }
      continue;
    }

    // 6. Claude Code incremental TaskCreate / task_create
    if (norm === "taskcreate" || norm === "task_create") {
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
      const resultId = extractTaskIdFromResult(resultByCallId.get(ev.call_id));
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
      if (!taskMap.has(id)) taskOrder.push(id);
      taskMap.set(id, {
        id,
        content,
        status,
        ...(priority ? { priority } : {}),
        ...(activeForm ? { activeForm } : {}),
      });
      lastTaskSeq = idx;
      lastTaskTs = ev.ts || lastTaskTs;
      lastTaskSource = rawName.trim() || "TaskCreate";
      continue;
    }

    // 7. Claude Code incremental TaskUpdate / task_update
    if (norm === "taskupdate" || norm === "task_update") {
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
        taskMap.delete(id);
        taskOrder = taskOrder.filter((k) => k !== id);
        lastTaskSeq = idx;
        lastTaskTs = ev.ts || lastTaskTs;
        lastTaskSource = rawName.trim() || "TaskUpdate";
        continue;
      }
      const prev = taskMap.get(id);
      const nextContent =
        asNonEmptyString(rec.subject) ??
        asNonEmptyString(rec.title) ??
        asNonEmptyString(rec.content) ??
        prev?.content;
      if (!nextContent) continue;
      const nextStatus = rawStatus ? normalizeTodoStatus(rawStatus) : (prev?.status ?? "pending");
      const nextPriority = asNonEmptyString(rec.priority) ?? prev?.priority;
      const nextActiveForm = asNonEmptyString(rec.activeForm) ?? asNonEmptyString(rec.active_form) ?? prev?.activeForm;
      if (!prev) taskOrder.push(id);
      taskMap.set(id, {
        id,
        content: nextContent,
        status: nextStatus,
        ...(nextPriority ? { priority: nextPriority } : {}),
        ...(nextActiveForm ? { activeForm: nextActiveForm } : {}),
      });
      lastTaskSeq = idx;
      lastTaskTs = ev.ts || lastTaskTs;
      lastTaskSource = rawName.trim() || "TaskUpdate";
    }
  }

  const incrementalItems: AgentTodoItem[] = [];
  for (const id of taskOrder) {
    const item = taskMap.get(id);
    if (item) incrementalItems.push(item);
    if (incrementalItems.length >= MAX_FALLBACK_TODO_ITEMS) break;
  }

  const useIncremental =
    lastTaskSeq >= 0 && (!latestSnapshot || lastTaskSeq > latestSnapshot.seq);

  const chosenItems = useIncremental ? incrementalItems : (latestSnapshot?.items ?? []);
  if (chosenItems.length === 0) return null;

  return {
    items: chosenItems,
    source: useIncremental ? lastTaskSource : latestSnapshot!.source,
    harness: harness || "unknown",
    updatedAt: useIncremental ? lastTaskTs : latestSnapshot!.updatedAt,
    summary: summarizeTodoItems(chosenItems),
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

export function ChatRuntimePinBar({
  agent,
  fallbackTodoList,
  onOpenInspector,
  defaultExpanded,
}: {
  agent: Agent;
  fallbackTodoList?: AgentTodoList | null;
  onOpenInspector?: (tab: ChatRuntimePinTab) => void;
  defaultExpanded?: boolean;
}) {
  const snapshotRuntime = (agent as AgentWithRuntime).runtime;
  const runtimeRevision = (agent as Agent & { runtimeRevision?: number }).runtimeRevision;
  const [fetchedRuntime, setFetchedRuntime] = useState<AgentRuntimeInfo | null>(null);
  const hostOnline = liveStore.use((s) => Boolean(s.devices[agent.deviceId]?.online));
  const storeFallbackTodo = clientFallbackTodoStore.use((s) => s.byAgent[agent.key] ?? null);
  const needsRuntimeFetch =
    (!snapshotRuntime && runtimeRevision !== undefined) ||
    (!snapshotRuntime?.todoList && Boolean(agent.sessionKey) && !agent.isShell);

  useEffect(() => {
    setFetchedRuntime(null);
  }, [agent.key, agent.sessionKey]);

  useEffect(() => {
    // Under large-fleet snapshot pressure, hostd omits inline `agent.runtime` and bumps `runtimeRevision`;
    // also fetch once when a live session has processes but no inline `todoList` yet so hostd registers
    // `runtimeDemand` and seeds historical todos without requiring the user to open the top popover first.
    if (!hostOnline || !needsRuntimeFetch) return;
    let alive = true;
    void rpcCall(agent.deviceId, "agent.runtime", { agent: agent.key }, RUNTIME_PIN_FETCH_TIMEOUT_MS)
      .then((res) => {
        if (alive && res) setFetchedRuntime(res);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [agent.deviceId, agent.key, agent.sessionKey, hostOnline, needsRuntimeFetch, runtimeRevision]);

  const effectiveRuntime = snapshotRuntime ?? fetchedRuntime ?? undefined;
  const processes = effectiveRuntime?.processes ?? [];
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
  const hasProcesses = processes.length > 0;

  const [expanded, setExpanded] = useState<boolean>(() =>
    defaultExpanded !== undefined ? defaultExpanded : readPinBarExpanded(agent.key),
  );
  const [activeTab, setActiveTab] = useState<ChatRuntimePinTab>(() => (hasTodos ? "todos" : "processes"));

  useEffect(() => {
    setExpanded(defaultExpanded !== undefined ? defaultExpanded : readPinBarExpanded(agent.key));
  }, [agent.key, defaultExpanded]);

  useEffect(() => {
    if (activeTab === "todos" && !hasTodos && hasProcesses) {
      setActiveTab("processes");
    } else if (activeTab === "processes" && !hasProcesses && hasTodos) {
      setActiveTab("todos");
    }
  }, [activeTab, hasProcesses, hasTodos]);

  const activeTodoHeadline = useMemo(() => {
    if (!todoList || todoList.items.length === 0) return "";
    const inProgress = todoList.items.find((it) => it.status === "in_progress");
    if (inProgress) return inProgress.activeForm || inProgress.content;
    const pending = todoList.items.find((it) => it.status === "pending");
    if (pending) return pending.content;
    return "全部完成";
  }, [todoList]);

  if (!hasTodos && !hasProcesses) return null;

  const toggleExpanded = () => {
    setExpanded((prev) => {
      const next = !prev;
      writePinBarExpanded(agent.key, next);
      return next;
    });
  };

  const completed = todoList?.summary.completed ?? 0;
  const total = todoList?.summary.total ?? 0;
  const inProgressCount = todoList?.summary.inProgress ?? 0;
  const allTodosDone = hasTodos && completed >= total;
  const isLiveRunning = inProgressCount > 0;
  const isIndeterminateProgress = hasTodos && completed === 0 && isLiveRunning;
  const pct = total > 0 ? Math.min(100, Math.round((completed / total) * 100)) : 0;
  const countSignature = `${completed}/${total}`;
  const headlineSignature = `${countSignature}:${activeTodoHeadline}`;
  const progressToneClass = allTodosDone ? " is-done" : isLiveRunning ? " is-live" : "";
  const progressIndeterminateClass = isIndeterminateProgress ? " is-indeterminate" : "";

  return (
    <section
      className={`rt-pin-wrap${expanded ? " is-expanded" : ""}${allTodosDone ? " is-all-done" : ""}${isLiveRunning ? " is-live" : ""}`}
      aria-label="实例任务与进程状态条"
      data-testid="chat-runtime-pin-bar"
    >
      <div className="rt-pin-bar">
        <button
          type="button"
          className="rt-pin-trigger"
          aria-expanded={expanded}
          onClick={toggleExpanded}
          title={expanded ? "收起任务与运行进程" : "展开查看任务清单与运行进程"}
        >
          {hasTodos ? (
            <>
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
                  <span key={countSignature} className="rt-pin-roll-item">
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
                    <span key={headlineSignature} className="rt-pin-roll-item truncate">
                      {activeTodoHeadline}
                    </span>
                  </span>
                </>
              ) : null}
            </>
          ) : null}

          {hasProcesses ? (
            <span className={`rt-pin-pill is-proc is-running${hasTodos ? " is-subtle" : ""}`}>
              <Activity size={11.5} className="rt-ic-live-proc" aria-hidden />
              <span>进程</span>
              <span className="rt-pin-roll-viewport mono num">
                <span key={processes.length} className="rt-pin-roll-item">
                  {processes.length}
                </span>
              </span>
            </span>
          ) : null}

          {expanded ? (
            <ChevronUp size={13} className="rt-pin-chev" aria-hidden />
          ) : (
            <ChevronDown size={13} className="rt-pin-chev" aria-hidden />
          )}
        </button>

        {onOpenInspector ? (
          <div className="rt-pin-actions">
            <button
              type="button"
              className="rt-pin-open-btn"
              title="在实例检查器中打开"
              aria-label="在实例检查器中打开"
              onClick={() => onOpenInspector(activeTab)}
            >
              <ExternalLink size={11} aria-hidden />
            </button>
          </div>
        ) : null}

        {!expanded && hasTodos ? (
          <span className="rt-pin-sr-meter" aria-hidden>
            <span
              className={`rt-pin-bar-progress-fill${progressToneClass}${progressIndeterminateClass}`}
              style={isIndeterminateProgress ? undefined : { width: `${pct}%` }}
            />
          </span>
        ) : null}
      </div>

      {expanded ? (
        <div className="rt-pin-drawer" data-testid="chat-runtime-pin-drawer">
          <div className="rt-pin-drawer-head">
            <div className="rt-pin-tabs" role="tablist" aria-label="运行态面板切换">
              {hasTodos ? (
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeTab === "todos"}
                  className={`rt-pin-tab is-todo${activeTab === "todos" ? " is-active" : ""}${isLiveRunning ? " is-live" : allTodosDone ? " is-done" : ""}`}
                  title={todoList?.source ? `任务清单（来源 ${todoList.source}）` : "任务清单"}
                  onClick={() => setActiveTab("todos")}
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
                </button>
              ) : null}
              {hasProcesses ? (
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeTab === "processes"}
                  className={`rt-pin-tab is-proc is-running${activeTab === "processes" ? " is-active" : ""}`}
                  onClick={() => setActiveTab("processes")}
                >
                  <Activity size={11.5} className="rt-ic-live-proc" aria-hidden />
                  <span>运行进程</span>
                  <span className="rt-pin-tab-count mono num">{processes.length}</span>
                </button>
              ) : null}
            </div>
            <div className="rt-pin-drawer-meta">
              {onOpenInspector ? (
                <button
                  type="button"
                  className="rt-pin-inspect-link"
                  title="在实例检查器中打开详细视图"
                  onClick={() => onOpenInspector(activeTab)}
                >
                  <ExternalLink size={11} aria-hidden />
                  <span>详细</span>
                </button>
              ) : null}
            </div>
          </div>

          {activeTab === "todos" && todoList ? (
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
          ) : null}

          {activeTab === "processes" && hasProcesses ? (
            <div className="rt-pin-list" role="list" aria-label="运行中进程">
              {processes.map((proc) => {
                const elapsed = formatProcessElapsed(proc.elapsedSec);
                const cpu = formatProcessCpu(proc.cpuPct);
                const rss = formatProcessRss(proc.rssKb);
                return (
                  <button
                    key={`${proc.pid}-${proc.ppid}`}
                    type="button"
                    role="listitem"
                    className="rt-pin-proc-row is-clickable"
                    title={`点击查看 ${proc.name}（PID ${proc.pid}）详细执行结果`}
                    onClick={() => requestOpenProcessDetail(agent.key, proc)}
                  >
                    <div className="rt-proc-top">
                      <div className="rt-proc-ident">
                        <span className="rt-proc-live-dot" aria-hidden />
                        <span className="rt-proc-name truncate" title={proc.name}>
                          {proc.name}
                        </span>
                        <span className="rt-proc-pid mono num">PID {proc.pid}</span>
                        {proc.state ? <span className="rt-proc-state mono">{proc.state}</span> : null}
                      </div>
                      <div className="rt-proc-metrics mono num">
                        {elapsed ? <span>{elapsed}</span> : null}
                        {cpu ? <span>{cpu}</span> : null}
                        {rss ? <span>{rss}</span> : null}
                        <ChevronRight size={11.5} className="rt-proc-chev" aria-hidden />
                      </div>
                    </div>
                    {proc.command ? (
                      <div className="rt-proc-cmd mono truncate" title={proc.command}>
                        {proc.command}
                      </div>
                    ) : null}
                    {proc.ports && proc.ports.length > 0 ? (
                      <div className="rt-proc-ports">
                        {proc.ports.map((port) => (
                          <span key={port} className="rt-proc-port-pill mono num">
                            :{port}
                          </span>
                        ))}
                      </div>
                    ) : null}
                  </button>
                );
              })}
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
