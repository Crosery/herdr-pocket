/**
 * AI-facing ergonomics for the `hrp` CLI: near-miss command/flag guidance, peer-message
 * preflight, and post-split pane readiness. Pure functions only (no I/O) so every friction
 * point an agent hit in practice stays pinned by deterministic tests.
 *
 * Evidence this module answers (2026-12-13/14 sessions in the "测试" space and image-51):
 * - `hrp split --panes N --harness codex` printed `ready: true` while Codex died a moment later
 *   with `account/read failed: workspace routing discovery timed out` and fell back to zsh.
 * - Agents fell back to `herdr-core read|wait|send` because hrp had no peer wait, refused
 *   local terminal reads, and had no `--cwd`/`--task` on split.
 * - `hrp agents tell <t> <text> --json` failed with Node's raw "Unknown option '--json'".
 * - A >4096-char `tell` failed as an opaque `invalid peer message`.
 * - "通过 hrp 记录任务" found no task verb at all and ended in a 450-line OpenCU GUI script.
 */
import {
  TASK_SCHEDULED_TIME_RE,
  isValidCalendarDateKey,
  sanitizeTaskSingleLineText,
  type Agent,
  type HostTasksListResponse,
  type HostTasksWriteResponse,
} from "@herdr-pocket/protocol";
import { LOADING, QUESTION } from "./firsttask.ts";
import { hasIdleComposerScreen } from "./hc.ts";

const ANSI_ESCAPE_RE = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-_]/g;

/** Plain text of a terminal screen (same normalization as `hc.ts`). */
function stripTerminalAnsi(screen: string): string {
  return screen.replace(/\r\n?/g, "\n").replace(ANSI_ESCAPE_RE, "");
}

/** Host-side ceiling for one peer message; mirrors `validateText` in `peers.ts`. */
export const PEER_TEXT_MAX_CHARS = 4096;
/** Characters `peers.ts` rejects (C0 controls except TAB and LF, plus DEL). */
export const PEER_TEXT_FORBIDDEN_CHAR_RE = /[\x00-\x08\x0b-\x1f\x7f]/;

/** Same budget hostd gives a new agent before typing its first task (`firsttask.ts`). */
export const SPLIT_READY_DEFAULT_TIMEOUT_MS = 45_000;
/** A program draws a splash first; never call it ready before this (`firsttask.ts` minMs). */
export const SPLIT_READY_MIN_MS = 1_500;
/** Screen unchanged this long with a healthy status counts as waiting for input (`firsttask.ts` stableMs). */
export const SPLIT_READY_STABLE_MS = 1_500;
/** Readiness/peer-wait poll cadence; matches the existing `PEER_POLL_MS` in `cli.ts`. */
export const HRP_POLL_MS = 500;
/** Upper bound for `hrp agents wait` so a forgotten wait cannot hang a tool call forever. */
export const AGENT_WAIT_DEFAULT_TIMEOUT_MS = 600_000;
/** Terminal rows read for readiness/diagnostics (enough for a TUI footer + the last error). */
export const READINESS_SCREEN_LINES = 60;

export interface CliGuide {
  code: string;
  message: string;
  hint?: string;
  example?: string;
  didYouMean?: string[];
  next: string[];
}

// ---------------------------------------------------------------------------
// Near-miss commands
// ---------------------------------------------------------------------------

export const TOP_LEVEL_COMMANDS = [
  "help", "version", "login", "up", "invite", "pair", "run", "status", "service", "devices", "spaces",
  "tasks", "task", "where", "whoami", "split", "tab", "rebalance", "agents", "read", "send", "keys", "logs", "open",
  "plugin", "plugins", "browser", "cu", "capabilities", "skill", "config", "update",
] as const;

export const AGENTS_SUBCOMMANDS = [
  "list", "self", "find", "tell", "reply", "receipt", "wait", "read", "send", "keys", "stop",
] as const;

export const TASKS_SUBCOMMANDS = ["list", "add", "batch"] as const;

/** Edit distance with adjacent transposition (insert/delete/substitute/swap = 1), used for "did you mean". */
export function editDistance(a: string, b: string): number {
  const x = Array.from(a.toLowerCase());
  const y = Array.from(b.toLowerCase());
  const d: number[][] = Array.from({ length: x.length + 1 }, (_, i) => Array.from({ length: y.length + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0)));
  for (let i = 1; i <= x.length; i += 1) {
    for (let j = 1; j <= y.length; j += 1) {
      const cost = x[i - 1] === y[j - 1] ? 0 : 1;
      d[i]![j] = Math.min(d[i - 1]![j]! + 1, d[i]![j - 1]! + 1, d[i - 1]![j - 1]! + cost);
      if (i > 1 && j > 1 && x[i - 1] === y[j - 2] && x[i - 2] === y[j - 1]) d[i]![j] = Math.min(d[i]![j]!, d[i - 2]![j - 2]! + 1);
    }
  }
  return d[x.length]![y.length]!;
}

/** Closest candidates: distance <= 1 for short words, <= 2 otherwise; prefix matches count as distance 1. */
export function closestMatches(input: string, candidates: readonly string[], limit = 3): string[] {
  const word = input.trim().toLowerCase().replace(/^-+/, "");
  if (!word) return [];
  const budget = word.length <= 4 ? 1 : 2;
  return candidates
    .map((c) => {
      const bare = c.replace(/^-+/, "").toLowerCase();
      const d = bare.startsWith(word) || word.startsWith(bare) ? Math.min(1, editDistance(word, bare)) : editDistance(word, bare);
      return { c, d };
    })
    .filter((m) => m.d <= budget)
    .sort((p, q) => p.d - q.d || p.c.localeCompare(q.c))
    .slice(0, limit)
    .map((m) => m.c);
}

const SPAWN_EXAMPLE = "hrp split --panes 2 --harness codex --wait-ready --task '<first instruction>'";
const TASKS_ADD_EXAMPLE = "hrp tasks add '<title>' --date 2026-12-15 --time 09:30-10:30 --priority p0";
const TASKS_BATCH_EXAMPLE = "hrp tasks batch --file tasks.json";

/** Guides calendar/todo/board near-misses straight to `hrp tasks`. */
export function taskBoardGuide(command: string): CliGuide {
  return {
    code: "usage",
    message: `unknown command: ${command}. Use \`hrp tasks\` (alias \`hrp task\`) to list, add, or batch-import calendar tasks.`,
    hint: "Record one task with `hrp tasks add`, or up to 60 tasks per request (auto-chunked) with `hrp tasks batch --file tasks.json` (never GUI-click with `hrp cu`).",
    example: TASKS_ADD_EXAMPLE,
    didYouMean: ["hrp tasks"],
    next: ["hrp tasks list", TASKS_ADD_EXAMPLE, TASKS_BATCH_EXAMPLE, "hrp tasks --help"],
  };
}

interface AliasRoute {
  use: string;
  example: string;
  hint?: string;
}

const TOP_LEVEL_ALIASES: Record<string, AliasRoute> = {
  ls: { use: "hrp agents list", example: "hrp agents list --json" },
  list: { use: "hrp agents list", example: "hrp agents list --json" },
  ps: { use: "hrp agents list", example: "hrp agents list --all --json" },
  agent: { use: "hrp agents", example: "hrp agents list --json" },
  tell: { use: "hrp agents tell", example: "hrp agents tell <device>/<agent> '<text>'" },
  message: { use: "hrp agents tell", example: "hrp agents tell <device>/<agent> '<text>'" },
  msg: { use: "hrp agents tell", example: "hrp agents tell <device>/<agent> '<text>'" },
  reply: { use: "hrp agents reply", example: "hrp agents reply <message-id> '<text>'" },
  receipt: { use: "hrp agents receipt", example: "hrp agents receipt <message-id>" },
  find: { use: "hrp agents find", example: "hrp agents find <text>" },
  wait: { use: "hrp agents wait", example: "hrp agents wait <device>/<agent> --timeout 600" },
  stop: { use: "hrp agents stop", example: "hrp agents stop <device>/<agent>" },
  spawn: { use: "hrp split", example: SPAWN_EXAMPLE, hint: "New agents are new panes in your bound tab." },
  new: { use: "hrp split", example: SPAWN_EXAMPLE, hint: "New agents are new panes in your bound tab." },
  create: { use: "hrp split", example: SPAWN_EXAMPLE, hint: "New agents are new panes in your bound tab." },
  launch: { use: "hrp split", example: SPAWN_EXAMPLE, hint: "New agents are new panes in your bound tab." },
  start: { use: "hrp split", example: SPAWN_EXAMPLE, hint: "New agents are new panes in your bound tab." },
  pane: { use: "hrp where", example: "hrp where --json" },
  panes: { use: "hrp where", example: "hrp where --json" },
  layout: { use: "hrp where", example: "hrp where --json" },
};

const TASK_WORDS = new Set(["todo", "todos", "calendar", "schedule", "board", "kanban", "reminder", "reminders"]);

/** Structured guidance for `hrp <unknown>`. */
export function guideUnknownCommand(cmd: string): CliGuide {
  const word = cmd.trim().toLowerCase();
  if (TASK_WORDS.has(word)) return taskBoardGuide(cmd);
  const alias = TOP_LEVEL_ALIASES[word];
  if (alias) {
    return {
      code: "usage",
      message: `unknown command: ${cmd}. Use \`${alias.use}\`.`,
      ...(alias.hint ? { hint: alias.hint } : {}),
      example: alias.example,
      didYouMean: [alias.use],
      next: [alias.example, `${alias.use} --help`],
    };
  }
  const near = closestMatches(word, TOP_LEVEL_COMMANDS);
  return {
    code: "usage",
    message: near.length ? `unknown command: ${cmd}. Did you mean: ${near.map((n) => `hrp ${n}`).join(", ")}?` : `unknown command: ${cmd}`,
    ...(near.length ? { didYouMean: near.map((n) => `hrp ${n}`) } : {}),
    example: "hrp where",
    next: [...near.map((n) => `hrp ${n} --help`), "hrp --help", "hrp capabilities --json"],
  };
}

/** Structured guidance for `hrp agents <unknown>`. */
export function guideUnknownAgentsSubcommand(sub: string): CliGuide {
  const word = sub.trim().toLowerCase();
  if (["create", "new", "spawn", "launch", "start", "add"].includes(word)) {
    return {
      code: "usage",
      message: `hrp agents has no "${sub}": new agents are new panes in your bound tab, created by \`hrp split\`.`,
      hint: "--harness picks the program (codex|claude|omp|self|shell); --wait-ready returns only once each new agent can take input; --task types its first instruction.",
      example: SPAWN_EXAMPLE,
      didYouMean: ["hrp split"],
      next: [SPAWN_EXAMPLE, "hrp split --help"],
    };
  }
  if (word === "task" || word === "tasks" || TASK_WORDS.has(word)) return taskBoardGuide(`agents ${sub}`);
  const near = closestMatches(word, AGENTS_SUBCOMMANDS);
  return {
    code: "usage",
    message: `unknown agents subcommand: ${sub} (expected ${AGENTS_SUBCOMMANDS.join("|")})${near.length ? `. Did you mean: ${near.map((n) => `hrp agents ${n}`).join(", ")}?` : ""}`,
    ...(near.length ? { didYouMean: near.map((n) => `hrp agents ${n}`) } : {}),
    example: "hrp agents list --json",
    next: [...near.map((n) => `hrp agents ${n} --help`), "hrp agents list", "hrp agents read <device>/<agent>"],
  };
}

/** Structured guidance for `hrp tasks <unknown>`. */
export function guideUnknownTasksSubcommand(sub: string): CliGuide {
  const word = sub.trim().toLowerCase();
  const near = closestMatches(word, TASKS_SUBCOMMANDS);
  return {
    code: "usage",
    message: `unknown tasks subcommand: ${sub} (expected ${TASKS_SUBCOMMANDS.join("|")})${near.length ? `. Did you mean: ${near.map((n) => `hrp tasks ${n}`).join(", ")}?` : ""}`,
    hint: "Aliases accepted: ls -> list, create/new -> add, import -> batch. For edits, pass --id <existing-hrp-task-id> to `hrp tasks add`.",
    example: TASKS_ADD_EXAMPLE,
    ...(near.length ? { didYouMean: near.map((n) => `hrp tasks ${n}`) } : {}),
    next: ["hrp tasks list", TASKS_ADD_EXAMPLE, TASKS_BATCH_EXAMPLE, "hrp tasks --help"],
  };
}

export const TASKS_LIST_VALID_FLAGS = [
  "--date", "--status", "--priority", "--source", "--query", "--limit", "--json", "--ai", "--help",
] as const;

export const TASKS_ADD_VALID_FLAGS = [
  "--title", "--date", "--time", "--trigger-at", "--priority", "--status", "--goal", "--notes",
  "--wake", "--no-wake", "--id", "--ref", "--url", "--space", "--assignee", "--json", "--ai", "--help",
] as const;

export const TASKS_BATCH_VALID_FLAGS = ["--file", "--stdin", "--json", "--ai", "--help"] as const;

const TASKS_FLAG_ALIASES: Readonly<Record<string, string>> = {
  "--date-key": "--date",
  "--date_key": "--date",
  "--day": "--date",
  "--scheduled-time": "--time",
  "--scheduled_time": "--time",
  "--slot": "--time",
  "--trigger_at": "--trigger-at",
  "--trigger-assistant": "--wake",
  "--trigger_assistant": "--wake",
  "--note": "--notes",
  "--desc": "--notes",
  "--description": "--notes",
  "--source-ref": "--ref",
  "--source_ref": "--ref",
  "--source-url": "--url",
  "--source_url": "--url",
  "--space-key": "--space",
  "--space_key": "--space",
  "--assignee-key": "--assignee",
  "--q": "--query",
  "--search": "--query",
};

/** Maps common AI flag spellings (`--date_key`, `--scheduled-time`, `--note`, `--q`) onto canonical `hrp tasks` flags. */
export function normalizeTasksArgv(argv: readonly string[]): string[] {
  const out: string[] = [];
  let afterDoubleDash = false;
  for (const arg of argv) {
    if (afterDoubleDash || arg === "--" || !arg.startsWith("--")) {
      if (arg === "--") afterDoubleDash = true;
      out.push(arg);
      continue;
    }
    const eq = arg.indexOf("=");
    const name = eq >= 0 ? arg.slice(0, eq) : arg;
    const to = TASKS_FLAG_ALIASES[name];
    out.push(to ? (eq >= 0 ? `${to}${arg.slice(eq)}` : to) : arg);
  }
  return out;
}

const BATCH_TASK_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,159}$/;
const BATCH_TASK_STATUSES = new Set(["todo", "doing", "review", "done"]);
const BATCH_TASK_PRIORITIES = new Set(["p0", "p1", "p2"]);

export interface HostTasksWriteReceiptExpectation {
  expectedCount?: number;
  expectDryRun?: boolean;
}

function isValidHostTaskRecord(v: unknown): boolean {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  const t = v as Record<string, unknown>;
  return (
    typeof t.id === "string" &&
    t.id.trim().length > 0 &&
    typeof t.title === "string" &&
    typeof t.dateKey === "string" &&
    t.dateKey.trim().length > 0 &&
    typeof t.priority === "string" &&
    typeof t.status === "string"
  );
}

/** Strictly validates a `GET /v1/host/tasks` JSON receipt before rendering. */
export function isValidHostTasksListResponse(v: unknown): v is HostTasksListResponse {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  const o = v as Record<string, unknown>;
  if (
    !Array.isArray(o.tasks) ||
    typeof o.total !== "number" ||
    !Number.isSafeInteger(o.total) ||
    o.total < 0 ||
    typeof o.returned !== "number" ||
    !Number.isSafeInteger(o.returned) ||
    o.returned < 0 ||
    o.returned !== o.tasks.length ||
    o.returned > o.total
  ) {
    return false;
  }
  const seen = new Set<string>();
  for (const item of o.tasks) {
    if (!isValidHostTaskRecord(item)) return false;
    const id = (item as { id: string }).id;
    if (seen.has(id)) return false;
    seen.add(id);
  }
  return true;
}

/**
 * Strictly validates a `POST /v1/host/tasks` JSON receipt before trusting or iterating `res.tasks`:
 * - Requires `ok === true`, exact `count` (and `createdCount + updatedCount === count` when present),
 *   and `tasks` containing `count` non-null task records with distinct non-empty string `id`s.
 * - Enforces `dryRun === true && version === 0` for dry-run preview receipts and
 *   `dryRun !== true && version >= 1` for committed write receipts.
 */
export function isValidHostTasksWriteResponse(
  v: unknown,
  opts?: HostTasksWriteReceiptExpectation,
): v is HostTasksWriteResponse {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  const o = v as Record<string, unknown>;
  if (o.ok !== true) return false;
  if (typeof o.count !== "number" || !Number.isSafeInteger(o.count) || o.count < 1) return false;
  if (opts?.expectedCount !== undefined && o.count !== opts.expectedCount) return false;
  if (typeof o.version !== "number" || !Number.isSafeInteger(o.version) || o.version < 0) return false;

  const isDry = o.dryRun === true;
  if (opts?.expectDryRun === true) {
    if (!isDry || o.version !== 0) return false;
  } else if (opts?.expectDryRun === false) {
    if (isDry || o.version < 1) return false;
  } else if (isDry ? o.version !== 0 : o.version < 1) {
    return false;
  }

  const hasCreated = o.createdCount !== undefined;
  const hasUpdated = o.updatedCount !== undefined;
  if (hasCreated !== hasUpdated) return false;
  if (hasCreated && hasUpdated) {
    if (
      typeof o.createdCount !== "number" ||
      !Number.isSafeInteger(o.createdCount) ||
      o.createdCount < 0 ||
      typeof o.updatedCount !== "number" ||
      !Number.isSafeInteger(o.updatedCount) ||
      o.updatedCount < 0 ||
      o.createdCount + o.updatedCount !== o.count
    ) {
      return false;
    }
  }

  if (!Array.isArray(o.tasks) || o.tasks.length !== o.count) return false;
  const seen = new Set<string>();
  for (const item of o.tasks) {
    if (!isValidHostTaskRecord(item)) return false;
    const id = (item as { id: string }).id;
    if (seen.has(id)) return false;
    seen.add(id);
  }
  if (o.task !== undefined) {
    if (!isValidHostTaskRecord(o.task)) return false;
    if (o.count === 1 && (o.task as { id: string }).id !== (o.tasks[0] as { id: string }).id) return false;
  }
  return true;
}

/**
 * Distinguishes a genuine older relay (which ignores `dryRun`, commits to SQLite with monotonic
 * `version >= 1`, and never emits `dryRun`/`todayKey`/`timeZone`) from a corrupted gateway that
 * stripped `dryRun` off a modern preview response (`version: 0` and/or `todayKey`/`timeZone` present).
 */
export function isLegacyHostTasksCommitFallback(v: unknown, expectedCount: number): v is HostTasksWriteResponse {
  if (!isValidHostTasksWriteResponse(v, { expectedCount, expectDryRun: false })) return false;
  const o = v as unknown as Record<string, unknown>;
  return o.dryRun === undefined && o.todayKey === undefined && o.timeZone === undefined;
}

function firstDefinedKey(obj: Record<string, unknown>, keys: readonly string[]): unknown {
  for (const k of keys) {
    if (k in obj && obj[k] !== undefined) return obj[k];
  }
  return undefined;
}

function batchItemError(index: number, detail: string): { error: CliGuide } {
  return {
    error: {
      code: "usage",
      message: `batch item #${index + 1}: ${detail}. Nothing was sent.`,
      example: TASKS_BATCH_EXAMPLE,
      next: ["hrp tasks --help"],
    },
  };
}

/**
 * Parses and strictly pre-validates a JSON array or `{ tasks: [...] }` for `hrp tasks batch`.
 * Validates EVERY item (dates, times, epoch bounds, wake rules, statuses, priorities, URLs,
 * and cross-chunk duplicate IDs) BEFORE sending chunk 1 so multi-chunk batches cannot partially commit
 * on malformed later items.
 */
export function parseBatchTasksPayload(rawText: string): { tasks: Record<string, unknown>[] } | { error: CliGuide } {
  const trimmed = rawText.trim();
  if (!trimmed) {
    return {
      error: {
        code: "usage",
        message: "batch input is empty: pass a JSON array `[{\"title\": \"...\"}]` or `{\"tasks\": [...]}` via --file <path> or stdin.",
        example: TASKS_BATCH_EXAMPLE,
        next: ["hrp tasks --help"],
      },
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (e) {
    return {
      error: {
        code: "usage",
        message: `invalid JSON in tasks batch input: ${(e as Error).message}`,
        hint: "Provide valid UTF-8 JSON: either an array of task objects or an object with a `tasks` array.",
        example: TASKS_BATCH_EXAMPLE,
        next: ["hrp tasks --help"],
      },
    };
  }
  const items = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === "object" && Array.isArray((parsed as Record<string, unknown>).tasks)
      ? ((parsed as Record<string, unknown>).tasks as unknown[])
      : null;
  if (!items) {
    return {
      error: {
        code: "usage",
        message: "batch JSON must be an array `[...]` or `{ \"tasks\": [...] }`.",
        example: TASKS_BATCH_EXAMPLE,
        next: ["hrp tasks --help"],
      },
    };
  }
  if (items.length === 0) {
    return {
      error: {
        code: "usage",
        message: "batch tasks array is empty; nothing to create.",
        example: TASKS_BATCH_EXAMPLE,
        next: ["hrp tasks --help"],
      },
    };
  }
  const tasks: Record<string, unknown>[] = [];
  const seenIds = new Set<string>();
  for (let i = 0; i < items.length; i += 1) {
    const it = items[i];
    if (!it || typeof it !== "object" || Array.isArray(it)) {
      return batchItemError(i, 'must be a JSON object with a non-empty string "title"');
    }
    const obj = it as Record<string, unknown>;
    const cleanTitle = typeof obj.title === "string" ? sanitizeTaskSingleLineText(obj.title) : "";
    if (!cleanTitle) {
      return batchItemError(i, 'is missing a non-empty string "title" (emoji-only and control-char-only titles are rejected)');
    }

    if ("id" in obj && obj.id !== undefined) {
      if (typeof obj.id !== "string" || !BATCH_TASK_ID_RE.test(obj.id.trim())) {
        return batchItemError(i, `invalid id "${String(obj.id)}"`);
      }
      const cleanId = obj.id.trim();
      if (seenIds.has(cleanId)) {
        return batchItemError(i, `duplicate id "${cleanId}" within the same batch`);
      }
      seenIds.add(cleanId);
    }

    const rawDateVal = firstDefinedKey(obj, ["dateKey", "date_key", "date"]);
    if (rawDateVal !== undefined && typeof rawDateVal !== "string") {
      return batchItemError(i, "dateKey must be a string (YYYY-MM-DD, today, or backlog)");
    }
    const rawDate = typeof rawDateVal === "string" ? rawDateVal.trim() : "";
    let dateKey = rawDate;
    if (rawDate && rawDate !== "backlog" && rawDate !== "today" && !isValidCalendarDateKey(rawDate)) {
      return batchItemError(i, `invalid dateKey "${rawDate}" (expected YYYY-MM-DD, today, or backlog)`);
    }

    const rawSchedVal = firstDefinedKey(obj, ["scheduledTime", "scheduled_time", "time"]);
    if (rawSchedVal !== undefined && typeof rawSchedVal !== "string") {
      return batchItemError(i, "scheduledTime must be a string (HH:MM or HH:MM-HH:MM)");
    }
    const scheduledTime = typeof rawSchedVal === "string" ? rawSchedVal.trim() : "";
    if (scheduledTime && !TASK_SCHEDULED_TIME_RE.test(scheduledTime)) {
      return batchItemError(i, `invalid scheduledTime "${scheduledTime}" (expected HH:MM or HH:MM-HH:MM)`);
    }

    const rawTriggerAt = firstDefinedKey(obj, ["triggerAt", "trigger_at"]);
    let hasTriggerAt = false;
    if (rawTriggerAt !== undefined && rawTriggerAt !== null) {
      if (typeof rawTriggerAt === "number") {
        if (!Number.isSafeInteger(rawTriggerAt) || rawTriggerAt <= 0) {
          return batchItemError(i, "triggerAt must be a positive safe integer epoch ms");
        }
        hasTriggerAt = true;
      } else if (typeof rawTriggerAt === "string" && rawTriggerAt.trim()) {
        const parsedTs = Date.parse(rawTriggerAt.trim());
        if (!Number.isFinite(parsedTs) || parsedTs <= 0) {
          return batchItemError(i, `invalid ISO triggerAt "${rawTriggerAt}"`);
        }
        hasTriggerAt = true;
      } else {
        return batchItemError(i, "triggerAt must be a positive epoch ms or ISO timestamp string");
      }
    } else if (scheduledTime && dateKey && dateKey !== "backlog" && dateKey !== "today") {
      // Timezone-independent epoch floor: dates strictly before 1969-12-31 are negative epoch ms
      // in EVERY IANA timezone (even UTC-12). Keep 1969-12-31 open locally because e.g.
      // 1969-12-31 23:30 in America/New_York is 1970-01-01T04:30Z (+16,200,000 ms); Relay's
      // dryRun/hostTasks authoritatively checks `resolved >= 0` in the Relay's timezone.
      if (dateKey < "1969-12-31") {
        return batchItemError(i, `scheduled time ${dateKey} ${scheduledTime} is before 1969-12-31`);
      }
    }

    if (dateKey === "backlog" && scheduledTime && !hasTriggerAt) {
      return batchItemError(i, "backlog task cannot set scheduledTime without an explicit dateKey or triggerAt");
    }

    const rawWake = firstDefinedKey(obj, ["triggerAssistant", "trigger_assistant", "wake"]);
    if (rawWake !== undefined && typeof rawWake !== "boolean") {
      return batchItemError(i, "triggerAssistant / wake must be a boolean");
    }
    const hasScheduleTarget = Boolean(hasTriggerAt || (dateKey !== "backlog" && scheduledTime));
    if (rawWake === true && !hasScheduleTarget) {
      return batchItemError(i, "triggerAssistant / wake=true requires a valid dateKey + scheduledTime or triggerAt");
    }

    const rawStatus = firstDefinedKey(obj, ["status"]);
    if (rawStatus !== undefined && (typeof rawStatus !== "string" || !BATCH_TASK_STATUSES.has(rawStatus.trim().toLowerCase()))) {
      return batchItemError(i, `invalid status "${String(rawStatus)}" (expected todo|doing|review|done)`);
    }

    const rawPriority = firstDefinedKey(obj, ["priority"]);
    if (rawPriority !== undefined && (typeof rawPriority !== "string" || !BATCH_TASK_PRIORITIES.has(rawPriority.trim().toLowerCase()))) {
      return batchItemError(i, `invalid priority "${String(rawPriority)}" (expected p0|p1|p2)`);
    }

    const rawUrl = firstDefinedKey(obj, ["sourceUrl", "source_url", "url"]);
    if (rawUrl !== undefined) {
      if (typeof rawUrl !== "string" || (rawUrl.trim() && !/^https?:\/\//i.test(rawUrl.trim()))) {
        return batchItemError(i, "sourceUrl must be an http:// or https:// string");
      }
    }

    for (const [label, keys] of [
      ["goal", ["goal"]],
      ["notes", ["notes", "note", "description"]],
      ["sourceRef", ["sourceRef", "source_ref", "ref"]],
      ["spaceKey", ["spaceKey", "space_key"]],
      ["assigneeAgentKey", ["assigneeAgentKey", "assignee_agent_key", "assignee"]],
      ["assigneeLabel", ["assigneeLabel", "assignee_label"]],
    ] as const) {
      const val = firstDefinedKey(obj, keys);
      if (val !== undefined && typeof val !== "string") {
        return batchItemError(i, `${label} must be a string`);
      }
    }

    tasks.push(obj);
  }
  return { tasks };
}

/**
 * Rewrites Node `parseArgs` errors ("Unknown option '--x'. To specify a positional argument
 * starting with a '-', place it at the end of the command after '--', as in '-- \"--x\"") into
 * one line naming the valid flags and the closest match.
 */
export function guideParseError(command: string, err: unknown, validFlags: readonly string[]): CliGuide {
  const raw = err instanceof Error ? err.message : String(err);
  const unknown = /Unknown option '([^']+)'/.exec(raw)?.[1];
  if (unknown) {
    const near = closestMatches(unknown, validFlags);
    return {
      code: "usage",
      message:
        `unknown option ${unknown} for "hrp ${command}"` +
        (near.length ? `. Did you mean ${near.join(" or ")}?` : "") +
        ` Valid: ${validFlags.join(" ")}`,
      ...(near.length ? { didYouMean: near } : {}),
      next: [`hrp ${command} --help`],
    };
  }
  const missing = /Option '(-[^ ']+)[^']*' argument missing/.exec(raw)?.[1];
  if (missing) {
    return { code: "usage", message: `${missing} needs a value for "hrp ${command}".`, next: [`hrp ${command} --help`] };
  }
  return { code: "usage", message: raw.split(". To specify a positional")[0]!, next: [`hrp ${command} --help`] };
}

// ---------------------------------------------------------------------------
// `hrp split` flag aliases
// ---------------------------------------------------------------------------

export const SPLIT_VALID_FLAGS = [
  "--panes", "--harness", "--grid", "--dry-run", "--request-id", "--wait-ready", "--timeout", "--task", "--help",
] as const;

/** Flags agents guessed that mean an existing option. */
export const SPLIT_FLAG_ALIASES: Readonly<Record<string, string>> = {
  "--prompt": "--task",
  "--message": "--task",
  "--text": "--task",
  "--instruction": "--task",
  "--agent": "--harness",
  "--launcher": "--harness",
  "--program": "--harness",
  "--wait": "--wait-ready",
  "--ready": "--wait-ready",
  "--total": "--panes",
};

const RAW_LAUNCH_EXAMPLE =
  "hrp split --panes 2 --harness shell --wait-ready && hrp agents send --raw <device>/<new-pane> 'cd <dir> && codex'";

/** Flags with no split equivalent: answer with the composite that does the job. */
export const SPLIT_UNSUPPORTED_FLAGS: Readonly<Record<string, { message: string; example: string }>> = {
  "--cwd": {
    message: "hrp split starts new panes in your own working directory; it has no --cwd.",
    example: RAW_LAUNCH_EXAMPLE,
  },
  "--dir": {
    message: "hrp split starts new panes in your own working directory; it has no --dir.",
    example: RAW_LAUNCH_EXAMPLE,
  },
  "--workdir": {
    message: "hrp split starts new panes in your own working directory; it has no --workdir.",
    example: RAW_LAUNCH_EXAMPLE,
  },
  "--model": {
    message: "hrp split launches the harness with its default arguments; it has no --model.",
    example: "hrp split --panes 2 --harness shell --wait-ready && hrp agents send --raw <device>/<new-pane> 'codex -m <model>'",
  },
};

export type SplitArgvResult = { argv: string[]; aliased: Array<{ from: string; to: string }> } | { error: CliGuide };

/** Maps guessed aliases onto real split flags (`--prompt x` -> `--task x`, `--agent=codex` -> `--harness=codex`). */
export function normalizeSplitArgv(argv: readonly string[]): SplitArgvResult {
  const out: string[] = [];
  const aliased: Array<{ from: string; to: string }> = [];
  let afterDoubleDash = false;
  for (const arg of argv) {
    if (afterDoubleDash || arg === "--" || !arg.startsWith("--")) {
      if (arg === "--") afterDoubleDash = true;
      out.push(arg);
      continue;
    }
    const eq = arg.indexOf("=");
    const name = eq >= 0 ? arg.slice(0, eq) : arg;
    const unsupported = SPLIT_UNSUPPORTED_FLAGS[name];
    if (unsupported) {
      return {
        error: {
          code: "usage",
          message: `${unsupported.message} Nothing changed.`,
          hint: "Start the panes, then launch the program yourself in the new shell pane with a raw send.",
          example: unsupported.example,
          next: ["hrp split --help", "hrp agents send --help"],
        },
      };
    }
    const to = SPLIT_FLAG_ALIASES[name];
    if (to) {
      aliased.push({ from: name, to });
      out.push(eq >= 0 ? `${to}${arg.slice(eq)}` : to);
    } else out.push(arg);
  }
  return { argv: out, aliased };
}

// ---------------------------------------------------------------------------
// Peer message preflight
// ---------------------------------------------------------------------------

/** Explains, before the round trip, why `peers.ts` would answer `invalid peer message`. */
export function preflightPeerText(text: string, command: string): CliGuide | null {
  // `peers.ts` counts UTF-16 code units (`text.length`); report the same unit.
  const length = text.length;
  if (!text.trim()) {
    return { code: "MESSAGE_EMPTY", message: `"hrp ${command}" needs non-empty message text.`, next: [`hrp ${command} --help`] };
  }
  if (length > PEER_TEXT_MAX_CHARS) {
    return {
      code: "MESSAGE_TOO_LONG",
      message: `message is ${length} characters; one peer message holds at most ${PEER_TEXT_MAX_CHARS}. Nothing was sent.`,
      hint: "Write the full brief to a file the peer can read and send a short message with its absolute path, or send it in numbered parts.",
      example: "hrp agents tell <device>/<agent> 'Spec is in /abs/path/brief.md: read it and start with section 1.'",
      next: [`hrp ${command} --help`],
    };
  }
  const bad = PEER_TEXT_FORBIDDEN_CHAR_RE.exec(text);
  if (bad) {
    const code = bad[0].charCodeAt(0);
    return {
      code: "MESSAGE_INVALID_CHARS",
      message: `message contains control character U+${code.toString(16).toUpperCase().padStart(4, "0")} at index ${bad.index}${code === 0x0d ? " (carriage return: use \\n line breaks)" : ""}. Nothing was sent.`,
      hint: "Peer messages allow printable text, TAB and LF only. Strip ANSI escapes and CR before sending.",
      next: [`hrp ${command} --help`],
    };
  }
  return null;
}

// ---------------------------------------------------------------------------
// Startup failure diagnostics
// ---------------------------------------------------------------------------

export type StartupFailureKind =
  | "codex_account_routing"
  | "launcher_not_found"
  | "auth_required"
  | "quota"
  | "network"
  | "exited";

export interface StartupDiagnosis {
  kind: StartupFailureKind;
  lastLine: string;
  hint: string;
}

function lastMeaningfulLines(screen: string, n: number): string[] {
  return stripTerminalAnsi(screen)
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(-n);
}

/** Classifies why a freshly spawned harness fell back to its shell, from its terminal tail. */
export function diagnoseStartupFailure(screen: string, harness: string): StartupDiagnosis {
  const tail = lastMeaningfulLines(screen, 24);
  const joined = tail.join("\n");
  const errorLine =
    tail.find((l) => /error|failed|denied|not found|unauthori[sz]ed|timed out|refused/i.test(l)) ?? tail.at(-1) ?? "";
  const lastLine = Array.from(errorLine).length > 160 ? `${Array.from(errorLine).slice(0, 160).join("")}…` : errorLine;
  if (/account\/read failed|workspace routing discovery/i.test(joined)) {
    return {
      kind: "codex_account_routing",
      lastLine,
      hint:
        "Codex exited during startup because it could not reach its Codex OAuth account/workspace backend " +
        "(proxy not listening, offline, or login expired). Fix the network/proxy or run `codex login status`, " +
        "or use a provider that does not require OAuth login, then relaunch Codex in that pane.",
    };
  }
  if (/command not found|no such file or directory|not recognized as an internal|ENOENT/i.test(joined)) {
    return { kind: "launcher_not_found", lastLine, hint: `The "${harness}" launcher is not on the host PATH. Install it or pick another --harness.` };
  }
  if (/unauthori[sz]ed|\b401\b|not logged in|please log ?in|api key|authenticat/i.test(joined)) {
    return { kind: "auth_required", lastLine, hint: `"${harness}" needs a login or API key on this host; finish it in that pane (a person may need to).` };
  }
  if (/rate.?limit|\b429\b|quota|usage limit|insufficient.?credit/i.test(joined)) {
    return { kind: "quota", lastLine, hint: `"${harness}" is out of quota or rate limited; switch harness or wait for the reset.` };
  }
  if (/ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|network|timed out|proxy/i.test(joined)) {
    return { kind: "network", lastLine, hint: `"${harness}" could not reach its backend at startup; check network/proxy settings on this host.` };
  }
  return { kind: "exited", lastLine, hint: `"${harness}" exited right after starting; read the pane to see why before relaunching.` };
}

// ---------------------------------------------------------------------------
// Pane readiness after `hrp split`
// ---------------------------------------------------------------------------

export type PaneReadyState = "ready" | "exited" | "blocked" | "starting" | "missing";

export interface PaneWatch {
  target: string;
  harness: string;
  state: PaneReadyState;
  seen: boolean;
  /** Last screen shape (whitespace-stripped) and when it last changed, for the stable-screen fallback. */
  shape: string;
  shapeSince: number;
  reason?: string;
  diagnosis?: StartupDiagnosis;
  how?: "composer" | "stable" | "shell";
}

export function newPaneWatch(target: string, harness: string, now: number): PaneWatch {
  return { target, harness, state: "starting", seen: false, shape: "", shapeSince: now };
}

const HEALTHY_STATUSES = new Set(["idle", "done"]);

/**
 * One observation step. Ready means the program can take input now: its composer is drawn
 * (`hasIdleComposerScreen`), or its status is idle/done and the screen has been still for
 * `SPLIT_READY_STABLE_MS` without a loading banner. A pane that falls back to its shell or
 * disappears is `exited`; a startup question (trust folder? log in?) is `blocked`.
 */
export function observePane(
  w: PaneWatch,
  agent: Pick<Agent, "isShell" | "exitedToShell" | "status"> | undefined,
  screen: string,
  now: number,
  startedAt: number,
): PaneWatch {
  if (w.state !== "starting" && w.state !== "missing") return w;
  if (!agent) {
    if (w.seen) return { ...w, state: "exited", reason: "pane closed right after starting", diagnosis: diagnoseStartupFailure(screen, w.harness) };
    return { ...w, state: "missing", reason: "new pane not listed yet" };
  }
  const seenWatch: PaneWatch = { ...w, seen: true, state: "starting", reason: undefined };
  if (w.harness === "shell") return { ...seenWatch, state: "ready", how: "shell" };
  if (agent.exitedToShell) {
    const diagnosis = diagnoseStartupFailure(screen, w.harness);
    return { ...seenWatch, state: "exited", reason: `${w.harness} exited back to the shell: ${diagnosis.lastLine || "(no output)"}`, diagnosis };
  }
  const tail = lastMeaningfulLines(screen, 6).join("\n");
  if (screen && QUESTION.test(tail)) {
    return { ...seenWatch, state: "blocked", reason: `waiting on a startup question: ${lastMeaningfulLines(screen, 1)[0] ?? ""}` };
  }
  const shape = screen.replace(/\s+/g, "");
  const shapeSince = shape === w.shape ? w.shapeSince : now;
  const next: PaneWatch = { ...seenWatch, shape, shapeSince, reason: agent.isShell ? "program not started yet" : `status ${agent.status}` };
  if (agent.isShell || now - startedAt < SPLIT_READY_MIN_MS) return next;
  if (screen && hasIdleComposerScreen(screen, w.harness)) return { ...next, state: "ready", how: "composer" };
  const settled = Boolean(shape) && now - shapeSince >= SPLIT_READY_STABLE_MS && !LOADING.test(lastMeaningfulLines(screen, 3).join("\n"));
  if (HEALTHY_STATUSES.has(agent.status) && settled) return { ...next, state: "ready", how: "stable" };
  return next;
}

/** Recovery commands for a pane that did not become ready. */
export function paneRecoveryNext(w: PaneWatch): string[] {
  const read = `hrp agents read ${w.target} --local --lines 40`;
  if (w.state === "exited") return [read, `hrp agents send --raw ${w.target} '${w.harness}'`];
  if (w.state === "blocked") return [read, `hrp agents keys ${w.target} Enter`];
  return [read, `hrp agents wait ${w.target}`];
}

// ---------------------------------------------------------------------------
// `hrp agents wait`
// ---------------------------------------------------------------------------

export type AgentWaitOutcome = "idle" | "blocked" | "exited" | "missing" | "working";

/** Whether a peer has finished its current turn (anything but `working` ends the wait). */
export function agentWaitOutcome(agent: Pick<Agent, "status" | "exitedToShell"> | undefined): AgentWaitOutcome {
  if (!agent) return "missing";
  if (agent.exitedToShell) return "exited";
  if (agent.status === "working") return "working";
  if (agent.status === "blocked") return "blocked";
  return "idle";
}

/** Parses `--timeout` in seconds (`90`, `90s`, `5m`); returns milliseconds or null. */
export function parseTimeoutSeconds(raw: string | undefined): number | null {
  if (raw === undefined) return null;
  const m = /^(\d+(?:\.\d+)?)(s|m)?$/i.exec(raw.trim());
  if (!m) return null;
  const n = Number(m[1]) * (m[2]?.toLowerCase() === "m" ? 60 : 1);
  return Number.isFinite(n) && n > 0 ? Math.round(n * 1000) : null;
}
