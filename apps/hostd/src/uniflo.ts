import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import { lstat, open as openAsync, realpath as realpathAsync, stat as statAsync } from "node:fs/promises";
import {
  BoundedUnifloSemaphore, destroyLoopbackAgentSocketsForBase, getUnifloJson, httpGetText, httpOpenStream,
  LOOPBACK_BACKGROUND_HTTP_AGENT, LOOPBACK_HTTP_AGENT, parseStreamRecord, shouldUseKeepAliveHttp,
} from "./unifloTransport.ts";
import { consumeLiveStream, parseLiveFrame, type LiveMessage } from "./unifloStream.ts";
import { collectLiveDescendantsFromIndex, computeChildrenRevision, fetchDescendantsBfs, isSubagentLifecycleToolName, UnifloEventsFlightCoordinator } from "./unifloSyncHelpers.ts";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, sep } from "node:path";
import {
  ANTIGRAVITY_TRUNCATED_RE,
  canonicalUnifloHarnessId,
  subagentState,
  extractModelExplicitEffort,
  formatModelSwitchSummary,
  isCommandErrorOutput,
  isDismissedCommandOutput,
  matchAntigravityHydration,
  parseConvPos,
  parseLocalCommandOutputTag,
  parseModelSwitchText,
  parseSlashCommandTag,
  sameMessage,
  sanitizeAntigravityUserMessageText,
  stripModelEffortSuffix,
  type Agent,
  type AgentUsageModelRow,
  type AgentUsageReport,
  type ConvEvent,
  type SessionHit,
  type SessionInfo,
  type SubSession,
  type UsageRow,
} from "@herdr-pocket/protocol";
import { AntigravityWorkerIdentity, countAntigravitySwarmWorkersSync } from "./antigravityWorkerIdentity.ts";
import { HistoryPageCoalescer } from "./unifloHistoryCoalesce.ts";
import { SessionUsageSwrCache } from "./usagePerformanceHelpers.ts";
import { readJsonlHeadThinkingFromFd } from "./jsonlHeadThinking.ts";
import { MissingSessionRevisions, SessionLineage, type LineageGrant, SupersededSessionRead, matchExactSessionStarts, strictlyIncreasingStarts } from "./sessionReadPolicy.ts";
import {
  CHILDREN_ROSTER_CACHE_TTL_FALLBACK_MS, CHILDREN_ROSTER_CACHE_TTL_LIVE_MS, ChildrenRosterCache, NamedSessionBackoff,
  SessionDiscoveryCoalescer, canPidOverrideExplicitHint, canUseCwdFallbackForAgent, clipToolInputForEvent, computeSessionEnrichOwnership,
  isSessionClaimedByOtherAgent, isSessionInAgentBirthWindow, mergeLiveRootsIntoFetchedRoots,
} from "./sessionSyncHelpers.ts";
import { measureHostStage } from "./hostStages.ts";
import { disambiguateSameCwdSessions } from "./sessionBindDisambig.ts";
import { type EventsPageResult, terminalMissingStatus, isTransientUnifloEventsError, sliceCachedEventsPage, UNIFLO_EVENTS_CACHE_MAX_ENTRIES, UNIFLO_EVENTS_CACHE_TTL_LIVE_MS, UNIFLO_EVENTS_CACHE_TTL_POLL_MS, UNIFLO_EVENTS_STALE_BG_REFRESH_DELAY_MS, UNIFLO_EVENTS_STALE_IF_ERROR_MAX_AGE_MS, UNIFLO_STALE_BG_COOLDOWN_BUFFER_MS, UnifloEventsResilience } from "./unifloEventsResilience.ts";
import { cleanTitle, run } from "./util.ts";
import { isFailedSubSession } from "./screenErrorDetector.ts";
export { UNIFLO_EVENTS_STALE_IF_ERROR_MAX_AGE_MS } from "./unifloEventsResilience.ts";

/** Subset of Uniflo schema v1 `Session` (crates/uniflo-schema/src/lib.rs). */
export interface UnifloSession {
  key: string;
  harness: string;
  title?: string;
  cwd?: string;
  model?: string;
  source?: string;
  preview?: string;
  updated_at: number;
  status: "idle" | "work";
  status_reason?: string;
  pid?: number;
  parent?: string;
  parent_call?: string;
  role?: string;
  agent_role?: string;
  started_at?: number;
  status_since?: number;
  usage?: {
    input?: number;
    output?: number;
    cache_read?: number;
    cache_write?: number;
    reasoning?: number;
    unpriced_steps?: number;
    cost_usd?: number | null;
    last_context_tokens?: number;
    context_limit?: number | null;
    steps?: number;
  };
}

/** Computes 0–100 cache hit ratio (1 decimal place) from Uniflo session usage counters. */
export function computeSessionCacheHitPct(u: UnifloSession["usage"]): number | undefined {
  if (!u) return undefined;
  const cacheRead = typeof u.cache_read === "number" && Number.isFinite(u.cache_read) && u.cache_read > 0 ? u.cache_read : 0;
  if (cacheRead <= 0) return undefined;
  const input = typeof u.input === "number" && Number.isFinite(u.input) && u.input > 0 ? u.input : 0;
  const cacheWrite = typeof u.cache_write === "number" && Number.isFinite(u.cache_write) && u.cache_write > 0 ? u.cache_write : 0;
  const denom = input + cacheRead + cacheWrite;
  if (denom <= 0) return undefined;
  return Math.round((cacheRead / denom) * 1000) / 10;
}

/** Clock slack between a terminal's creation (hc) and a session's start (Uniflo), same machine. */
const BORN_SLACK_MS = 2000;
/** Freshness window for SWR-cached `recentModels()` 30-day usage queries. */
const RECENT_MODELS_SWR_TTL_MS = 60_000;
/** Maximum direct child sessions returned by `children()`. */
const CHILDREN_RESULT_LIMIT = 100;
/** Global limit for periodic `is:sub` snapshot fetches; hitting it marks the in-memory sub-session index truncated. */
const SUB_SESSIONS_GLOBAL_LIMIT = 300;
/** Maximum per-session seen watermark event IDs retained for BARGEIN-03 rewrite deduplication. */
const MAX_SEEN_WATERMARK_IDS_PER_SESSION = 512;
/** Maximum sessions tracked in causal watermark maps. */
const MAX_WATERMARK_SESSIONS = 512;
/** Default timeout for Uniflo JSON GET requests (strictly below client RPC timeouts to fail fast on stalls). */
export const UNIFLO_GET_TIMEOUT_MS = 5_000;
/** Default timeout for Uniflo harness SVG icon requests. */
const UNIFLO_ICON_TIMEOUT_MS = 5_000;
/** Maximum concurrent interactive Uniflo HTTP GET requests (`session.events`, `children`, `usage`) to `:7311`. */
export const UNIFLO_INTERACTIVE_MAX_CONCURRENCY = 8;
/** Maximum concurrent background Uniflo HTTP GET requests (named refresh, subagent rollups) to `:7311`. */
export const UNIFLO_BACKGROUND_MAX_CONCURRENCY = 3;

/** Consecutive 5xx / timeout failures on a session's `/events` endpoint before activating cooldown backoff. */
export const EVENTS_FAILURE_COOLDOWN_THRESHOLD = 2;
/** Base cooldown window (ms) after consecutive `/events` 5xx/timeout failures on the same sessionKey. */
export const EVENTS_FAILURE_COOLDOWN_BASE_MS = 3_000;
/** Maximum exponential cooldown window (ms) for a persistently failing session's `/events` endpoint. */
export const EVENTS_FAILURE_COOLDOWN_MAX_MS = 30_000;
/** Maximum distinct failing sessions tracked in the per-session `/events` failure backoff map. */
const EVENTS_FAILURE_STATE_MAX = 256;
/** One second before the first reconnect; cap retries at the same ceiling as failed event reads. */
const LIVE_RECONNECT_INITIAL_MS = 1_000;

/** Yield point during multi-step Antigravity full-transcript hydration so WS heartbeats keep firing. */
const HYDRATION_YIELD_LINE_BYTES = 128 * 1024;
/** Maximum cached immutable `before` pagination pages retained independently of live head SSE ticks. */
const HISTORY_EVENTS_CACHE_MAX = 64;

/** The parts of a session that change what agents show: a new one, its status, process or title. */
const sessionSig = (s: UnifloSession): string => `${s.status}|${s.pid ?? ""}|${s.title ?? ""}|${s.parent ?? ""}`;

const plain = (s: string | undefined, max: number): string | undefined =>
  s ? s.replace(/<\/?[\w-]+[^>]*>/g, " ").replace(/\s+/g, " ").trim().slice(0, max) || undefined : undefined;

function toInfo(s: UnifloSession): SessionInfo {
  return {
    key: s.key,
    harness: s.harness,
    title: cleanTitle(s.title),
    cwd: s.cwd,
    model: s.model,
    preview: plain(s.preview, 200),
    status: s.status === "work" ? "working" : "idle",
    startedAt: s.started_at,
    updatedAt: s.updated_at,
    costUsd: typeof s.usage?.cost_usd === "number" ? s.usage.cost_usd : undefined,
    steps: s.usage?.steps,
    parent: s.parent,
  };
}

function toUsage(r: Record<string, unknown>): UsageRow {
  const n = (...keys: string[]) => keys.map((k) => r[k]).find((v): v is number => typeof v === "number" && Number.isFinite(v)) ?? 0;
  return {
    key: String(r.key ?? ""),
    label: String(r.label ?? r.key ?? ""),
    sessions: n("sessions"),
    steps: n("steps"),
    prompts: n("prompts"),
    input: n("input", "input_tokens"),
    output: n("output", "output_tokens"),
    cacheRead: n("cache_read", "cacheRead", "cache_read_input_tokens"),
    cacheWrite: n("cache_write", "cacheWrite", "cache_creation", "cache_creation_input_tokens"),
    costUsd: n("cost_usd", "costUsd"),
  };
}

/** Harness-injected blocks (skill routers, reminders, hooks) that are not part of the conversation. */
const INJECTED_TAG =
  /<(skill-recommendation|system-reminder|system_message|ephemeral_message|session_context|system|user-prompt-submit-hook|command-(?:name|message|args)|local-command-(?:stdout|stderr|caveat)|environment_context|context|instructions)\b[^>]*>[\s\S]*?<\/\1>/gi;

const ANSI_CLEAN_RE = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-_]/g;

function isEmptyLocalCommandStdout(raw: string): boolean {
  const m = /^\s*<local-command-(?:stdout|stderr)>([\s\S]*?)<\/local-command-(?:stdout|stderr)>\s*$/i.exec(raw);
  if (!m) return false;
  return !m[1]!.replace(ANSI_CLEAN_RE, "").trim();
}

function isLeakedHarnessNoise(raw: string, subtype?: string): boolean {
  const sub = subtype?.trim().toLowerCase();
  if (sub === "system_message" || sub === "developer") return true;
  const trimmed = raw.trim();
  if (!trimmed) return true;
  if (/^<(?:SYSTEM_MESSAGE|ephemeral_message|session_context|INSTRUCTIONS)\b[\s\S]*<\/(?:SYSTEM_MESSAGE|ephemeral_message|session_context|INSTRUCTIONS)>\s*$/i.test(trimmed)) {
    return true;
  }
  if (/^\[Image:\s*original\b[^\]]*\]$/i.test(trimmed)) return true;
  if (/^\[desktop-send\]$/i.test(trimmed)) return true;
  if (/^Base directory for this skill:\s+\S+$/i.test(trimmed)) return true;
  return false;
}

function isBoilerplateCommandCaveat(raw: string): boolean {
  const stripped = raw
    .replace(/<local-command-caveat\b[^>]*>[\s\S]*?<\/local-command-caveat>/gi, "")
    .replace(/<system-reminder\b[^>]*data-role=["']command-caveat["'][^>]*>[\s\S]*?<\/system-reminder>/gi, "")
    .replace(/<environment_context\b[^>]*>[\s\S]*?<\/environment_context>/gi, "")
    .trim();
  if (!stripped) return true;
  if (/^\s*Caveat:\s*The messages below were generated by the user while running local commands\b/i.test(stripped)) {
    return true;
  }
  return false;
}

/** One readable line for an injected block, e.g. `推荐技能 docs` or `已切换模型为 ...`. */
export function summarizeInjected(text: string, subtype?: string): string {
  const sw = parseModelSwitchText(text, subtype);
  if (sw && (sw.model || sw.thinking)) return formatModelSwitchSummary(sw);

  const cmdTag = parseSlashCommandTag(text);
  if (cmdTag) return `命令 ${cmdTag.full}`.slice(0, 60);

  const localOut = parseLocalCommandOutputTag(text);
  if (localOut) {
    const body = localOut.body.replace(/\s+/g, " ").trim();
    if (localOut.isError) return body ? `命令失败 · ${body.slice(0, 44)}` : "命令失败";
    return body ? `命令输出 · ${body.slice(0, 44)}` : "命令已执行";
  }

  const skill = /<skill-recommendation\b[^>]*\bname="([^"]+)"/.exec(text);
  if (skill) return `推荐技能 ${skill[1]}`;
  if (/<system-reminder\b/.test(text)) return "系统提醒";
  const tag = /^\s*<([\w-]+)/.exec(text);
  if (tag) return tag[1]!;
  const sub = subtype?.split(".").pop();
  const line = text.trim().split("\n")[0] ?? "";
  return sub ? `${sub}${line ? ` · ${line.slice(0, 40)}` : ""}` : line.slice(0, 60) || "系统消息";
}

function finalizeSystemNote(
  e: ConvEvent & Record<string, unknown>,
  text: string,
  subtype?: string,
): ConvEvent | null {
  if (!text || isEmptyLocalCommandStdout(text) || isBoilerplateCommandCaveat(text)) return null;
  const subLower = subtype?.trim().toLowerCase();
  if (subLower === "checkpoint" || subLower === "compact_boundary" || subLower === "compact") {
    return {
      ...e,
      kind: "system",
      text,
      subtype: "compact",
      summary: typeof e.summary === "string" && e.summary.trim() ? e.summary.trim() : "上下文已压缩",
    } as ConvEvent;
  }
  const localOut = parseLocalCommandOutputTag(text);
  if (localOut) {
    if (!localOut.body || isDismissedCommandOutput(localOut.body)) {
      return null;
    }
    const swOut = localOut.isError ? null : parseModelSwitchText(text, subtype);
    if (swOut && (swOut.model || swOut.thinking)) {
      return {
        ...e,
        kind: "system",
        text: localOut.body,
        subtype: "model_switch",
        summary: formatModelSwitchSummary(swOut),
      } as ConvEvent;
    }
    if (swOut?.ackOnly) return null;
    return {
      ...e,
      kind: "system",
      text: localOut.body,
      subtype: localOut.isError ? "command_error" : "command_output",
      summary: localOut.isError ? "命令失败" : "命令输出",
    } as ConvEvent;
  }

  const sw = parseModelSwitchText(text, subtype);
  if (sw) {
    if (sw.model || sw.thinking) {
      return {
        ...e,
        kind: "system",
        text,
        subtype: "model_switch",
        summary: formatModelSwitchSummary(sw),
      } as ConvEvent;
    }
    if (sw.ackOnly) return null;
  }
  if (isLeakedHarnessNoise(text, subtype)) return null;
  const cmdTag = parseSlashCommandTag(text);
  const resolvedSubtype = subtype ?? (cmdTag ? "command" : /<system-reminder\b/i.test(text) ? "reminder" : undefined);
  return {
    ...e,
    kind: "system",
    text,
    ...(resolvedSubtype ? { subtype: resolvedSubtype } : {}),
    summary: summarizeInjected(text, resolvedSubtype),
  } as ConvEvent;
}

/**
 * Coalesces `[command echo, local-command-stdout/stderr]` pairs so failed `/model` or `/effort`
 * switches become a single `command_error` row (never a false `model_switch`), `/cost` or `/context`
 * outputs carry their command label, and consecutive identical `system` rows deduplicate cleanly.
 */
export function coalesceLocalCommandEvents(events: ConvEvent[]): ConvEvent[] {
  const out: ConvEvent[] = [];
  for (let i = 0; i < events.length; i += 1) {
    const cur = events[i]!;
    const next = i + 1 < events.length ? events[i + 1] : undefined;
    if (
      cur.kind === "system" &&
      next?.kind === "system" && next.session === cur.session &&
      (next.subtype === "command_output" || next.subtype === "command_error")
    ) {
      const tag = parseSlashCommandTag(cur.text);
      const isModelCmd =
        cur.subtype === "model_switch" ||
        (tag && /^\/(?:model|models|switch|effort|thinking|reasoning|reasoning-effort)$/i.test(tag.name));
      if (tag || isModelCmd) {
        const cleanBody = next.text.replace(ANSI_CLEAN_RE, "").trim();
        const label = tag?.full ?? cur.summary?.replace(/^命令\s+/, "") ?? "命令";
        const isErr = next.subtype === "command_error" || isCommandErrorOutput(cleanBody);
        if (isDismissedCommandOutput(cleanBody)) {
          i += 1;
          continue;
        }
        out.push({
          ...next,
          id: next.id,
          ts: cur.ts,
          pos: next.pos ?? cur.pos,
          kind: "system",
          subtype: isErr ? "command_error" : "command_output",
          summary: label,
          text: cleanBody,
        });
        i += 1;
        continue;
      }
    }
    const prev = out[out.length - 1];
    if (
      cur.kind === "system" &&
      prev?.kind === "system" && prev.session === cur.session &&
      prev.subtype === cur.subtype &&
      prev.summary === cur.summary &&
      prev.text === cur.text
    ) {
      continue;
    }
    out.push(cur);
  }
  return out;
}

/**
 * Separates what the person wrote and the agent said from what the harness injected.
 * Injected content is kept (folded) so nothing is lost; usage ticks and empty command noise are dropped.
 */
export function cleanEvent(e: ConvEvent & Record<string, unknown>): ConvEvent | null {
  if (e.kind === "usage") return null;
  if (e.kind === "system") {
    const text = typeof e.text === "string" ? e.text.trim() : "";
    return finalizeSystemNote(e, text, e.subtype);
  }
  if (e.kind === "user_message" && typeof e.text === "string") {
    if (e.synthetic) return finalizeSystemNote(e, e.text.trim(), "自动插入");
    const sanitizedMeta = sanitizeAntigravityUserMessageText(e.text);
    const sourceEvent = sanitizedMeta.stripped
      ? {
          ...e,
          text: sanitizedMeta.text,
          ...(sanitizedMeta.strippedTruncatedMetaTail ? { truncated: true } : {}),
        }
      : e;
    const blocks = sourceEvent.text.match(INJECTED_TAG);
    if (!blocks) {
      const sw = parseModelSwitchText(sourceEvent.text);
      if (sw && (sw.model || sw.thinking)) {
        return {
          ...sourceEvent,
          kind: "system",
          text: sourceEvent.text.trim(),
          subtype: "model_switch",
          summary: formatModelSwitchSummary(sw),
        } as ConvEvent;
      }
      if (sw?.ackOnly) return null;
      return sourceEvent;
    }
    const text = sourceEvent.text.replace(INJECTED_TAG, "").replace(/\n{3,}/g, "\n\n").trim();
    const injected = blocks.join("\n\n");
    if (!text) return finalizeSystemNote(sourceEvent, injected);
    return { ...sourceEvent, text, injected };
  }
  return e;
}

/** The longest tool output / string tool input the client gets; it shows a preview. */
const TOOL_OUTPUT_MAX = 4000;
const TOOL_INPUT_MAX = 4000;
/** Higher structured-payload cap for Todo/plan tool calls so long multi-step checklists are never clipped mid-JSON. */
const TODO_TOOL_INPUT_MAX = 64 * 1024;
const TODO_TOOL_NAMES = new Set([
  "todo",
  "todowrite",
  "writetodos",
  "updateplan",
  "planupdate",
  "updatesteps",
  "updatetodolist",
  "taskcreate",
  "taskupdate",
]);
export function isTodoToolName(name: unknown): boolean {
  if (typeof name !== "string") return false;
  const norm = name.trim().toLowerCase().split(/[.:/]|__/).pop()?.trim().replace(/_/g, "") ?? "";
  return TODO_TOOL_NAMES.has(norm);
}
/** Maximum characters for a single conversation message sent to the client (aligned with MAX_TERMINAL_SEND_CHARS = 262_144, surrogate-safe). */
const MESSAGE_TEXT_MAX = 262_144;

/** Matches both bare Uniflo Antigravity event IDs (`s3103` for user inputs) and suffixed IDs (`s3103:a`, `s3103:r`, `s3103:u`). */
const ANTIGRAVITY_EVENT_ID_RE = /^s(\d+)(?::([aur]))?$/;

function resolveAntigravityEventSlot(explicitSlot: string | undefined, kind: unknown): "a" | "u" | "r" {
  if (explicitSlot === "a" || explicitSlot === "u" || explicitSlot === "r") return explicitSlot;
  if (kind === "reasoning") return "r";
  if (kind === "assistant_message") return "a";
  return "u";
}
const MAX_FULL_TRANSCRIPT_LINE_BYTES = 4 * 1024 * 1024;
const MAX_FULL_TRANSCRIPT_INDEX_CACHE = 8;

interface FullTranscriptIndexEntry {
  size: number;
  mtimeMs: number;
  ino: number;
  indexedOffset: number;
  offsets: Map<number, { offset: number; length: number }>;
}

const fullTranscriptIndexCache = new Map<string, FullTranscriptIndexEntry>();

/** Clips `s` to at most `maxChars` UTF-16 code units without splitting a surrogate pair. */
export function clipCharsSafe(s: string, maxChars: number): { text: string; truncated: boolean } {
  if (s.length <= maxChars) return { text: s, truncated: false };
  let end = maxChars;
  if (end > 0) {
    const code = s.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  }
  return { text: `${s.slice(0, end)}\n…`, truncated: true };
}

function clipToolInput(input: unknown, maxChars = TOOL_INPUT_MAX): { value: unknown; truncated: boolean } {
  if (typeof input === "string") {
    const clipped = clipCharsSafe(input, maxChars);
    return { value: clipped.text, truncated: clipped.truncated };
  }
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { value: input, truncated: false };
  }
  let truncated = false;
  const src = input as Record<string, unknown>;
  let copy: Record<string, unknown> | null = null;
  for (const [k, v] of Object.entries(src)) {
    if (typeof v === "string" && v.length > maxChars) {
      copy ??= { ...src };
      copy[k] = clipCharsSafe(v, maxChars).text;
      truncated = true;
    }
  }
  return { value: copy ?? input, truncated };
}

function resolveAntigravityFullTranscriptPath(rawSource: string, allowedRoot?: string): string | null {
  const resolved = resolveTranscriptPath(rawSource);
  if (!resolved) return null;
  let realSource: string;
  try {
    realSource = realpathSync(resolved);
  } catch {
    return null;
  }
  if (basename(realSource) !== "transcript.jsonl") return null;
  const root = allowedRoot ?? join(homedir(), ".gemini");
  let realRoot: string;
  try {
    realRoot = realpathSync(root);
  } catch {
    realRoot = root;
  }
  const normalizedRoot = realRoot.endsWith(sep) ? realRoot : `${realRoot}${sep}`;
  if (realSource !== realRoot && !realSource.startsWith(normalizedRoot)) return null;

  const fullPath = join(dirname(realSource), "transcript_full.jsonl");
  try {
    const st = lstatSync(fullPath);
    if (st.isSymbolicLink() || !st.isFile()) return null;
  } catch {
    return null;
  }
  return fullPath;
}

const STEP_INDEX_KEY_BUF = Buffer.from('"step_index"', "ascii");
const FAST_FULL_SCAN_LIMIT = 256 * 1024;
const TAIL_PROBE_BYTES = 128 * 1024;
const BSEARCH_WINDOW_BYTES = 32 * 1024;

function extractStepIndexFromBytes(buf: Buffer, lineStart: number, lineEnd: number): number {
  const scanEnd = Math.min(lineEnd, lineStart + 512);
  // A missing key is common on metadata rows. Never search the rest of the file for it.
  if (scanEnd - lineStart <= STEP_INDEX_KEY_BUF.length) return -1;
  let pos = buf.subarray(lineStart, scanEnd).indexOf(STEP_INDEX_KEY_BUF);
  if (pos < 0) return -1;
  pos += lineStart + STEP_INDEX_KEY_BUF.length;
  while (pos < scanEnd && (buf[pos] === 0x20 || buf[pos] === 0x09)) pos++;
  if (pos >= scanEnd || buf[pos] !== 0x3a) return -1; // ':'
  pos++;
  while (pos < scanEnd && (buf[pos] === 0x20 || buf[pos] === 0x09)) pos++;
  if (pos >= scanEnd || buf[pos]! < 0x30 || buf[pos]! > 0x39) return -1;
  let val = 0;
  while (pos < scanEnd) {
    const ch = buf[pos]!;
    if (ch < 0x30 || ch > 0x39) break;
    val = val * 10 + (ch - 0x30);
    pos++;
  }
  return Number.isSafeInteger(val) ? val : -1;
}

function indexCompleteLinesInBuffer(
  buf: Buffer,
  validLen: number,
  fileBaseOffset: number,
  skipFirstPartial: boolean,
  includeTrailingWithoutNewline: boolean,
  offsets: Map<number, { offset: number; length: number }>,
): { firstStep: number; lastStep: number; consumedEnd: number } {
  let cursor = 0;
  if (skipFirstPartial) {
    const firstNl = buf.indexOf(0x0a, 0);
    if (firstNl < 0 || firstNl >= validLen) {
      return { firstStep: -1, lastStep: -1, consumedEnd: fileBaseOffset };
    }
    cursor = firstNl + 1;
  }
  let firstStep = -1;
  let lastStep = -1;
  let consumedEnd = fileBaseOffset + cursor;
  while (cursor < validLen) {
    const nl = buf.indexOf(0x0a, cursor);
    if (nl < 0 || nl >= validLen) {
      if (includeTrailingWithoutNewline) {
        const len = validLen - cursor;
        if (len > 0 && len <= MAX_FULL_TRANSCRIPT_LINE_BYTES) {
          const step = extractStepIndexFromBytes(buf, cursor, validLen);
          if (step >= 0) {
            offsets.set(step, { offset: fileBaseOffset + cursor, length: len });
            if (firstStep < 0) firstStep = step;
            lastStep = step;
          }
        }
        consumedEnd = fileBaseOffset + validLen;
      }
      break;
    }
    const len = nl - cursor;
    if (len > 0 && len <= MAX_FULL_TRANSCRIPT_LINE_BYTES) {
      const step = extractStepIndexFromBytes(buf, cursor, nl);
      if (step >= 0) {
        offsets.set(step, { offset: fileBaseOffset + cursor, length: len });
        if (firstStep < 0) firstStep = step;
        lastStep = step;
      }
    }
    cursor = nl + 1;
    consumedEnd = fileBaseOffset + cursor;
  }
  return { firstStep, lastStep, consumedEnd };
}

function getOrCreateTranscriptCacheEntry(
  fullPath: string,
  size: number,
  mtimeMs: number,
  ino: number,
): FullTranscriptIndexEntry {
  let entry = fullTranscriptIndexCache.get(fullPath);
  if (entry) {
    fullTranscriptIndexCache.delete(fullPath);
    fullTranscriptIndexCache.set(fullPath, entry);
    if (entry.ino === ino && entry.size === size && entry.mtimeMs === mtimeMs) {
      return entry;
    }
    if (entry.ino !== ino || size < entry.size) {
      entry = undefined;
    } else {
      entry.size = size;
      entry.mtimeMs = mtimeMs;
    }
  }
  if (!entry) {
    entry = { size, mtimeMs, ino, indexedOffset: 0, offsets: new Map() };
    if (fullTranscriptIndexCache.size >= MAX_FULL_TRANSCRIPT_INDEX_CACHE) {
      const oldest = fullTranscriptIndexCache.keys().next().value;
      if (oldest !== undefined) fullTranscriptIndexCache.delete(oldest);
    }
    fullTranscriptIndexCache.set(fullPath, entry);
  }
  return entry;
}

const ENCLOSING_SCAN_CHUNK_BYTES = 64 * 1024;

function probeEnclosingLineSync(
  fd: number,
  fileSize: number,
  anchor: number,
  offsets: Map<number, { offset: number; length: number }>,
): { step: number; lineStart: number; consumedEnd: number } {
  const chunkBuf = Buffer.allocUnsafe(ENCLOSING_SCAN_CHUNK_BYTES);
  let lineStart = 0;
  let backPos = Math.min(anchor, fileSize);
  let backScanned = 0;
  while (backPos > 0 && backScanned < MAX_FULL_TRANSCRIPT_LINE_BYTES) {
    const readLen = Math.min(ENCLOSING_SCAN_CHUNK_BYTES, backPos);
    const readOff = backPos - readLen;
    const n = readSync(fd, chunkBuf, 0, readLen, readOff);
    if (n <= 0) break;
    const nl = chunkBuf.lastIndexOf(0x0a, n - 1);
    if (nl >= 0) {
      lineStart = readOff + nl + 1;
      break;
    }
    backPos = readOff;
    backScanned += n;
  }

  let lineEnd = fileSize;
  let fwdPos = Math.min(anchor, fileSize);
  let fwdScanned = 0;
  while (fwdPos < fileSize && fwdScanned < MAX_FULL_TRANSCRIPT_LINE_BYTES) {
    const readLen = Math.min(ENCLOSING_SCAN_CHUNK_BYTES, fileSize - fwdPos);
    const n = readSync(fd, chunkBuf, 0, readLen, fwdPos);
    if (n <= 0) break;
    const nl = chunkBuf.indexOf(0x0a, 0);
    if (nl >= 0 && nl < n) {
      lineEnd = fwdPos + nl;
      break;
    }
    fwdPos += n;
    fwdScanned += n;
  }

  const lineLen = lineEnd - lineStart;
  let step = -1;
  if (lineLen > 0 && lineLen <= MAX_FULL_TRANSCRIPT_LINE_BYTES) {
    const headLen = Math.min(lineLen, 1024);
    const headN = readSync(fd, chunkBuf, 0, headLen, lineStart);
    if (headN > 0) step = extractStepIndexFromBytes(chunkBuf, 0, headN);
    if (step < 0 && lineLen > headLen) {
      const tailLen = Math.min(lineLen, 1024);
      const tailN = readSync(fd, chunkBuf, 0, tailLen, lineEnd - tailLen);
      if (tailN > 0) step = extractStepIndexFromBytes(chunkBuf, 0, tailN);
    }
    if (step >= 0) {
      offsets.set(step, { offset: lineStart, length: lineLen });
    }
  }
  return { step, lineStart, consumedEnd: Math.min(fileSize, lineEnd + 1) };
}

async function probeEnclosingLineAsync(
  fh: Awaited<ReturnType<typeof openAsync>>,
  fileSize: number,
  anchor: number,
  offsets: Map<number, { offset: number; length: number }>,
): Promise<{ step: number; lineStart: number; consumedEnd: number }> {
  const chunkBuf = Buffer.allocUnsafe(ENCLOSING_SCAN_CHUNK_BYTES);
  let lineStart = 0;
  let backPos = Math.min(anchor, fileSize);
  let backScanned = 0;
  while (backPos > 0 && backScanned < MAX_FULL_TRANSCRIPT_LINE_BYTES) {
    const readLen = Math.min(ENCLOSING_SCAN_CHUNK_BYTES, backPos);
    const readOff = backPos - readLen;
    const { bytesRead: n } = await fh.read(chunkBuf, 0, readLen, readOff);
    if (n <= 0) break;
    const nl = chunkBuf.lastIndexOf(0x0a, n - 1);
    if (nl >= 0) {
      lineStart = readOff + nl + 1;
      break;
    }
    backPos = readOff;
    backScanned += n;
  }

  let lineEnd = fileSize;
  let fwdPos = Math.min(anchor, fileSize);
  let fwdScanned = 0;
  while (fwdPos < fileSize && fwdScanned < MAX_FULL_TRANSCRIPT_LINE_BYTES) {
    const readLen = Math.min(ENCLOSING_SCAN_CHUNK_BYTES, fileSize - fwdPos);
    const { bytesRead: n } = await fh.read(chunkBuf, 0, readLen, fwdPos);
    if (n <= 0) break;
    const nl = chunkBuf.indexOf(0x0a, 0);
    if (nl >= 0 && nl < n) {
      lineEnd = fwdPos + nl;
      break;
    }
    fwdPos += n;
    fwdScanned += n;
  }

  const lineLen = lineEnd - lineStart;
  let step = -1;
  if (lineLen > 0 && lineLen <= MAX_FULL_TRANSCRIPT_LINE_BYTES) {
    const headLen = Math.min(lineLen, 1024);
    const { bytesRead: headN } = await fh.read(chunkBuf, 0, headLen, lineStart);
    if (headN > 0) step = extractStepIndexFromBytes(chunkBuf, 0, headN);
    if (step < 0 && lineLen > headLen) {
      const tailLen = Math.min(lineLen, 1024);
      const { bytesRead: tailN } = await fh.read(chunkBuf, 0, tailLen, lineEnd - tailLen);
      if (tailN > 0) step = extractStepIndexFromBytes(chunkBuf, 0, tailN);
    }
    if (step >= 0) {
      offsets.set(step, { offset: lineStart, length: lineLen });
    }
  }
  return { step, lineStart, consumedEnd: Math.min(fileSize, lineEnd + 1) };
}

function locateWantedStepsSync(
  fd: number,
  fileSize: number,
  entry: FullTranscriptIndexEntry,
  wantedSteps: Set<number>,
): void {
  const hasAll = () => {
    for (const s of wantedSteps) {
      if (!entry.offsets.has(s)) return false;
    }
    return true;
  };
  if (hasAll() || fileSize <= 0) return;

  if (fileSize <= FAST_FULL_SCAN_LIMIT) {
    const buf = Buffer.allocUnsafe(fileSize);
    const n = readSync(fd, buf, 0, fileSize, 0);
    if (n > 0) {
      indexCompleteLinesInBuffer(buf, n, 0, false, true, entry.offsets);
      entry.indexedOffset = n;
    }
    return;
  }

  // Fast tail probe: recent steps sit near EOF (avoids scanning tens of MB synchronously).
  const tailStart = Math.max(0, fileSize - TAIL_PROBE_BYTES);
  const tailLen = fileSize - tailStart;
  const tailBuf = Buffer.allocUnsafe(tailLen);
  const tailRead = readSync(fd, tailBuf, 0, tailLen, tailStart);
  if (tailRead > 0) {
    indexCompleteLinesInBuffer(tailBuf, tailRead, tailStart, tailStart > 0, true, entry.offsets);
  }
  if (hasAll()) return;

  // Monotonic binary search across [0, fileSize] with >32 KiB enclosing-line expansion (EB-10).
  const probeBuf = Buffer.allocUnsafe(BSEARCH_WINDOW_BYTES);
  for (const target of wantedSteps) {
    if (entry.offsets.has(target)) continue;
    const ranges: Array<[number, number]> = [[0, fileSize]];
    let budget = 32;
    while (ranges.length > 0 && budget-- > 0 && !entry.offsets.has(target)) {
      let [lo, hi] = ranges.pop()!;
      while (lo < hi && budget > 0) {
        budget -= 1;
        const mid = Math.floor((lo + hi) / 2);
        const toRead = Math.min(BSEARCH_WINDOW_BYTES, fileSize - mid);
        const n = readSync(fd, probeBuf, 0, toRead, mid);
        if (n <= 0) break;
        const { firstStep, lastStep, consumedEnd } = indexCompleteLinesInBuffer(
          probeBuf,
          n,
          mid,
          mid > 0,
          mid + n >= fileSize,
          entry.offsets,
        );
        if (entry.offsets.has(target)) break;
        if (firstStep < 0 || lastStep < 0) {
          // EB-10: probe landed inside an oversized >32 KiB line — locate its exact boundaries without discarding [lo, lineStart).
          const enc = probeEnclosingLineSync(fd, fileSize, mid, entry.offsets);
          if (entry.offsets.has(target)) break;
          if (enc.step >= 0) {
            if (target < enc.step) {
              if (enc.lineStart <= lo) break;
              hi = enc.lineStart;
            } else if (target > enc.step) {
              if (enc.consumedEnd <= lo || enc.consumedEnd >= hi) break;
              lo = enc.consumedEnd;
            } else {
              break;
            }
            continue;
          }
          if (enc.consumedEnd < hi && enc.consumedEnd > lo) ranges.push([enc.consumedEnd, hi]);
          if (enc.lineStart > lo && enc.lineStart < hi) {
            hi = enc.lineStart;
            continue;
          }
          break;
        }
        if (target < firstStep) {
          if (mid <= lo) {
            // Check enclosing line at `lo` in case `lo` landed right before/inside the target oversized line.
            const enc = probeEnclosingLineSync(fd, fileSize, lo, entry.offsets);
            if (enc.step >= 0 && target < enc.step && enc.lineStart > lo) {
              hi = enc.lineStart;
              continue;
            }
            break;
          }
          hi = mid;
        } else if (target > lastStep) {
          const nextLo = Math.max(mid + 1, consumedEnd);
          if (nextLo <= lo) break;
          lo = nextLo;
        } else {
          break;
        }
      }
    }
  }
}

function readFullTranscriptStepFieldFd(
  fd: number,
  entry: FullTranscriptIndexEntry,
  stepIndex: number,
  slot: "a" | "u" | "r",
): string | null {
  const loc = entry.offsets.get(stepIndex);
  if (!loc || loc.length <= 0 || loc.length > MAX_FULL_TRANSCRIPT_LINE_BYTES) return null;
  try {
    const buf = Buffer.allocUnsafe(loc.length);
    const n = readSync(fd, buf, 0, loc.length, loc.offset);
    if (n <= 0) return null;
    const obj = JSON.parse(buf.subarray(0, n).toString("utf8")) as Record<string, unknown>;
    const raw = slot === "r" ? obj.thinking : obj.content;
    return typeof raw === "string" ? raw : null;
  } catch {
    return null;
  }
}

function applyFullTextMatch(
  e: ConvEvent & Record<string, unknown>,
  truncMatch: RegExpExecArray,
  fullText: string | null,
): ConvEvent & Record<string, unknown> {
  if (!fullText || typeof e.text !== "string") return e;
  const matched = matchAntigravityHydration(e.text, truncMatch, fullText);
  return matched !== null ? { ...e, text: matched } : e;
}

/**
 * Hydrates Antigravity compact-transcript middle-truncated events (`\n<truncated N bytes>\n`)
 * from the sibling `transcript_full.jsonl`, guarded by strict prefix/suffix matching and path safety.
 * Uses targeted tail-probe + O(log N) binary search so even multi-tens-of-MB transcripts never
 * trigger a full-file synchronous event-loop stall.
 */
export function hydrateAntigravityEvents(
  sessionKey: string,
  events: Array<ConvEvent & Record<string, unknown>>,
  sourcePath: string | undefined,
  allowedRoot?: string,
): Array<ConvEvent & Record<string, unknown>> {
  if (!sourcePath || !sessionKey.startsWith("antigravity:")) return events;
  const wantedSteps = new Set<number>();
  for (const e of events) {
    if (typeof e.text !== "string" || typeof e.id !== "string") continue;
    if (!ANTIGRAVITY_TRUNCATED_RE.test(e.text)) continue;
    const idMatch = ANTIGRAVITY_EVENT_ID_RE.exec(e.id);
    if (!idMatch) continue;
    const stepIndex = Number(idMatch[1]);
    if (Number.isSafeInteger(stepIndex)) wantedSteps.add(stepIndex);
  }
  if (wantedSteps.size === 0) return events;

  const fullPath = resolveAntigravityFullTranscriptPath(sourcePath, allowedRoot);
  if (!fullPath) return events;

  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(fullPath);
    if (st.isSymbolicLink() || !st.isFile()) return events;
  } catch {
    return events;
  }
  const entry = getOrCreateTranscriptCacheEntry(fullPath, st.size, st.mtimeMs, st.ino);
  let fd: number;
  try {
    fd = openSync(fullPath, "r");
  } catch {
    return events;
  }
  try {
    locateWantedStepsSync(fd, st.size, entry, wantedSteps);
    return events.map((e) => {
      if (typeof e.text !== "string" || typeof e.id !== "string") return e;
      const truncMatch = ANTIGRAVITY_TRUNCATED_RE.exec(e.text);
      if (!truncMatch) return e;
      const idMatch = ANTIGRAVITY_EVENT_ID_RE.exec(e.id);
      if (!idMatch) return e;
      const stepIndex = Number(idMatch[1]);
      const slot = resolveAntigravityEventSlot(idMatch[2], e.kind);
      const fullText = readFullTranscriptStepFieldFd(fd, entry, stepIndex, slot);
      return applyFullTextMatch(e, truncMatch, fullText);
    });
  } finally {
    closeSync(fd);
  }
}

async function resolveAntigravityFullTranscriptPathAsync(
  rawSource: string,
  allowedRoot?: string,
): Promise<string | null> {
  const resolved = resolveTranscriptPath(rawSource);
  if (!resolved) return null;
  let realSource: string;
  try {
    realSource = await realpathAsync(resolved);
  } catch {
    return null;
  }
  if (basename(realSource) !== "transcript.jsonl") return null;
  const root = allowedRoot ?? join(homedir(), ".gemini");
  let realRoot: string;
  try {
    realRoot = await realpathAsync(root);
  } catch {
    realRoot = root;
  }
  const normalizedRoot = realRoot.endsWith(sep) ? realRoot : `${realRoot}${sep}`;
  if (realSource !== realRoot && !realSource.startsWith(normalizedRoot)) return null;

  const fullPath = join(dirname(realSource), "transcript_full.jsonl");
  try {
    const st = await lstat(fullPath);
    if (st.isSymbolicLink() || !st.isFile()) return null;
  } catch {
    return null;
  }
  return fullPath;
}

/** Fully asynchronous `fs.promises` variant used on live `UnifloAdapter.events()` hot paths. */
export const ANTIGRAVITY_HYDRATE_BUDGET_MS = 1_500;
export async function hydrateAntigravityEventsAsync(sessionKey: string, events: Array<ConvEvent & Record<string, unknown>>, sourcePath: string | undefined, allowedRoot?: string, budgetMs = ANTIGRAVITY_HYDRATE_BUDGET_MS): Promise<Array<ConvEvent & Record<string, unknown>>> {
  if (!sourcePath || !sessionKey.startsWith("antigravity:")) return events;
  const deadline = Number.isFinite(budgetMs) && budgetMs >= 0 ? performance.now() + budgetMs : Infinity;
  const wantedSteps = new Set<number>();
  for (const e of events) {
    if (typeof e.text !== "string" || typeof e.id !== "string") continue;
    if (!ANTIGRAVITY_TRUNCATED_RE.test(e.text)) continue;
    const idMatch = ANTIGRAVITY_EVENT_ID_RE.exec(e.id);
    if (!idMatch) continue;
    const stepIndex = Number(idMatch[1]);
    if (Number.isSafeInteger(stepIndex)) wantedSteps.add(stepIndex);
  }
  if (wantedSteps.size === 0) return events;

  const fullPath = await resolveAntigravityFullTranscriptPathAsync(sourcePath, allowedRoot);
  if (!fullPath) return events;

  let st: Awaited<ReturnType<typeof lstat>>;
  try {
    st = await lstat(fullPath);
    if (st.isSymbolicLink() || !st.isFile()) return events;
  } catch {
    return events;
  }
  const entry = getOrCreateTranscriptCacheEntry(fullPath, st.size, st.mtimeMs, st.ino);
  let fh: Awaited<ReturnType<typeof openAsync>>;
  try {
    fh = await openAsync(fullPath, "r");
  } catch {
    return events;
  }
  try {
    const hasAll = () => {
      for (const s of wantedSteps) {
        if (!entry.offsets.has(s)) return false;
      }
      return true;
    };
    if (!hasAll() && st.size > 0) {
      if (st.size <= FAST_FULL_SCAN_LIMIT) {
        const buf = Buffer.allocUnsafe(st.size);
        const { bytesRead } = await fh.read(buf, 0, st.size, 0);
        if (bytesRead > 0) {
          indexCompleteLinesInBuffer(buf, bytesRead, 0, false, true, entry.offsets);
          entry.indexedOffset = bytesRead;
        }
      } else {
        const tailStart = Math.max(0, st.size - TAIL_PROBE_BYTES);
        const tailLen = st.size - tailStart;
        const tailBuf = Buffer.allocUnsafe(tailLen);
        const { bytesRead } = await fh.read(tailBuf, 0, tailLen, tailStart);
        if (bytesRead > 0) {
          indexCompleteLinesInBuffer(tailBuf, bytesRead, tailStart, tailStart > 0, true, entry.offsets);
        }
        if (!hasAll() && performance.now() < deadline) {
          const probeBuf = Buffer.allocUnsafe(BSEARCH_WINDOW_BYTES);
          for (const target of wantedSteps) {
            if (performance.now() >= deadline || entry.offsets.has(target)) continue;
            const ranges: Array<[number, number]> = [[0, st.size]];
            let budget = 32;
            while (ranges.length > 0 && budget-- > 0 && !entry.offsets.has(target) && performance.now() < deadline) {
              let [lo, hi] = ranges.pop()!;
              while (lo < hi && budget > 0) {
                budget -= 1;
                const mid = Math.floor((lo + hi) / 2);
                const toRead = Math.min(BSEARCH_WINDOW_BYTES, st.size - mid);
                const res = await fh.read(probeBuf, 0, toRead, mid);
                if (res.bytesRead <= 0) break;
                const { firstStep, lastStep, consumedEnd } = indexCompleteLinesInBuffer(
                  probeBuf,
                  res.bytesRead,
                  mid,
                  mid > 0,
                  mid + res.bytesRead >= st.size,
                  entry.offsets,
                );
                if (entry.offsets.has(target)) break;
                if (firstStep < 0 || lastStep < 0) {
                  // EB-10: probe landed inside an oversized >32 KiB line — locate its exact boundaries without discarding [lo, lineStart).
                  const enc = await probeEnclosingLineAsync(fh, st.size, mid, entry.offsets);
                  if (entry.offsets.has(target)) break;
                  if (enc.step >= 0) {
                    if (target < enc.step) {
                      if (enc.lineStart <= lo) break;
                      hi = enc.lineStart;
                    } else if (target > enc.step) {
                      if (enc.consumedEnd <= lo || enc.consumedEnd >= hi) break;
                      lo = enc.consumedEnd;
                    } else {
                      break;
                    }
                    continue;
                  }
                  if (enc.consumedEnd < hi && enc.consumedEnd > lo) ranges.push([enc.consumedEnd, hi]);
                  if (enc.lineStart > lo && enc.lineStart < hi) {
                    hi = enc.lineStart;
                    continue;
                  }
                  break;
                }
                if (target < firstStep) {
                  if (mid <= lo) {
                    const enc = await probeEnclosingLineAsync(fh, st.size, lo, entry.offsets);
                    if (enc.step >= 0 && target < enc.step && enc.lineStart > lo) {
                      hi = enc.lineStart;
                      continue;
                    }
                    break;
                  }
                  hi = mid;
                } else if (target > lastStep) {
                  const nextLo = Math.max(mid + 1, consumedEnd);
                  if (nextLo <= lo) break;
                  lo = nextLo;
                } else {
                  break;
                }
              }
            }
          }
        }
      }
    }

    const out: Array<ConvEvent & Record<string, unknown>> = [];
    for (const e of events) {
      if (typeof e.text !== "string" || typeof e.id !== "string") {
        out.push(e);
        continue;
      }
      const truncMatch = ANTIGRAVITY_TRUNCATED_RE.exec(e.text);
      if (!truncMatch) {
        out.push(e);
        continue;
      }
      const idMatch = ANTIGRAVITY_EVENT_ID_RE.exec(e.id);
      if (!idMatch) {
        out.push(e);
        continue;
      }
      const stepIndex = Number(idMatch[1]);
      const slot = resolveAntigravityEventSlot(idMatch[2], e.kind);
      const loc = entry.offsets.get(stepIndex);
      let fullText: string | null = null;
      if (loc && loc.length > 0 && loc.length <= MAX_FULL_TRANSCRIPT_LINE_BYTES && performance.now() < deadline) {
        try {
          const buf = Buffer.allocUnsafe(loc.length);
          const { bytesRead } = await fh.read(buf, 0, loc.length, loc.offset);
          if (bytesRead > 0) {
            const obj = JSON.parse(buf.subarray(0, bytesRead).toString("utf8")) as Record<string, unknown>;
            const raw = slot === "r" ? obj.thinking : obj.content;
            if (typeof raw === "string") fullText = raw;
          }
          if (loc.length >= HYDRATION_YIELD_LINE_BYTES) {
            await new Promise<void>((resolve) => setImmediate(resolve));
          }
        } catch {
          fullText = null;
        }
      }
      out.push(applyFullTextMatch(e, truncMatch, fullText));
    }
    return out;
  } finally {
    await fh.close();
  }
}

/** What the client gets for one Uniflo event: injected blocks folded, usage ticks dropped, oversized payloads clipped safely. */
export function toConvEvent(raw: ConvEvent & Record<string, unknown>): ConvEvent | null {
  const e = cleanEvent(raw);
  if (!e) return null;
  const out = { ...e, pos: e.pos === undefined || e.pos === null ? undefined : String(e.pos) };
  if (e.kind === "tool_result" && typeof e.output === "string" && e.output.length > TOOL_OUTPUT_MAX) {
    const clipped = clipCharsSafe(e.output, TOOL_OUTPUT_MAX);
    return { ...out, output: clipped.text, truncated: true } as ConvEvent;
  }
  if (e.kind === "tool_call" && e.input !== undefined) {
    const clipped = clipToolInputForEvent({ name: e.name, input: e.input, defaultMax: TOOL_INPUT_MAX, todoMax: TODO_TOOL_INPUT_MAX, messageMax: MESSAGE_TEXT_MAX, isTodoTool: isTodoToolName, clipStr: clipCharsSafe, clipDefault: clipToolInput });
    if (clipped.truncated) return { ...out, input: clipped.value, truncated: true } as ConvEvent;
  }
  if (
    (e.kind === "assistant_message" || e.kind === "user_message" || e.kind === "reasoning" || e.kind === "system") &&
    typeof e.text === "string" &&
    e.text.length > MESSAGE_TEXT_MAX
  ) {
    const clipped = clipCharsSafe(e.text, MESSAGE_TEXT_MAX);
    return { ...out, text: clipped.text, truncated: true } as ConvEvent;
  }
  return out as ConvEvent;
}

/** `max_text` asked of the events API (256 KiB UTF-8 so long CJK messages are never byte-chopped prematurely). */
const PAGE_TEXT_MAX = 256 * 1024;

/**
 * True when the events API returns this live-stream event unchanged: no field is long enough for
 * `max_text` to cut, and no Antigravity compact truncation marker requires `transcript_full.jsonl` hydration.
 */
export function sameAsPage(raw: Record<string, unknown>): boolean {
  for (const v of Object.values(raw)) {
    if (v === null || v === undefined || typeof v === "number" || typeof v === "boolean") continue;
    if (typeof v === "string" && ANTIGRAVITY_TRUNCATED_RE.test(v)) return false;
    if (Buffer.byteLength(typeof v === "string" ? v : JSON.stringify(v)) > PAGE_TEXT_MAX - 200) return false;
  }
  return true;
}

/** A new event of one session as the phone gets it, or null for "something changed: read the page again". */
export type LiveListener = (event: ConvEvent | null) => void;

const SVG_TAGS = new Set(["svg", "g", "path", "circle", "ellipse", "rect", "polygon", "polyline", "line", "title"]);

/**
 * A harness icon as the phone may draw it, or undefined: a small SVG made of
 * plain shapes only (no scripts, styles, links, images or event handlers).
 */
export function safeIconSvg(raw: string): string | undefined {
  const svg = raw.replace(/<\?xml[^>]*\?>/g, "").replace(/<!--[\s\S]*?-->/g, "").trim();
  if (!svg.startsWith("<svg") || !svg.endsWith("</svg>") || svg.length > 65_536) return undefined;
  for (const m of svg.matchAll(/<\/?\s*([A-Za-z][\w:.-]*)/g)) if (!SVG_TAGS.has(m[1]!.toLowerCase())) return undefined;
  if (/<!|(?:^|[^\w:-])on\w+\s*=|href|url\s*\(|javascript:|data:/i.test(svg)) return undefined;
  return svg;
}

/** herdr/hc program name -> canonical Uniflo harness id (covers all 33 Uniflo harnesses + CLI wrappers like mcode -> minimax). */
export function harnessId(name: string | undefined): string | undefined {
  return canonicalUnifloHarnessId(name);
}

const DEFAULT_TRANSCRIPT_TAIL_BYTES = 64 * 1024;
const MAX_TRANSCRIPT_META_CACHE = 500;

function resolveTranscriptPath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return join(homedir(), trimmed.slice(2));
  }
  return trimmed;
}

const GEMINI_SESSION_UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const GEMINI_FILE_KEY = /^gemini:session-.+-([0-9a-f]{8})$/i;

/** Gemini's Uniflo key is sometimes the transcript filename; the CLI resumes by UUID. */
async function geminiSessionId(session: UnifloSession): Promise<string | undefined> {
  if (session.parent || !session.source || !GEMINI_FILE_KEY.test(session.key)) return undefined;
  const path = resolveTranscriptPath(session.source);
  const fileName = basename(path);
  if (!isAbsolute(path) || !/\.jsonl?$/.test(fileName) || `gemini:${fileName.replace(/\.jsonl?$/, "")}` !== session.key) return undefined;
  try {
    if (!(await lstat(path)).isFile()) return undefined;
    const file = await openAsync(path, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      if (!(await file.stat()).isFile()) return undefined;
      const buffer = Buffer.alloc(4096);
      const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
      const header = buffer.toString("utf8", 0, bytesRead);
      const id = /^\s*\{[^}]*?"sessionId"\s*:\s*"([0-9a-f-]+)"/i.exec(header)?.[1];
      return id && GEMINI_SESSION_UUID.test(id) && session.key.toLowerCase().endsWith(`-${id.slice(0, 8).toLowerCase()}`) ? id : undefined;
    } finally {
      await file.close();
    }
  } catch {
    return undefined;
  }
}

function extractTranscriptMessageText(content: unknown): string {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const b = block as Record<string, unknown>;
    if (b.type === "text" && typeof b.text === "string" && b.text.trim()) {
      parts.push(b.text.trim());
    }
  }
  return parts.join("\n").trim();
}

function isSyntheticQueueText(text: string): boolean {
  if (!text) return true;
  if (/^<task-notification\b/i.test(text)) return true;
  return false;
}

function lineMayContainMeta(raw: string): boolean {
  return (
    raw.includes('"model"') ||
    raw.includes('"modelId"') ||
    raw.includes('"requestedModel"') ||
    raw.includes('"thinking') ||
    raw.includes('"effort"') ||
    raw.includes('"perTurnEffort"') ||
    raw.includes('"reasoning_effort"')
  );
}

function extractMetaFromParsedJsonlObject(
  obj: Record<string, any>,
  needModel: boolean,
  needThinking: boolean,
): { model?: string; thinkingLevel?: string } {
  const isMainApiRequest =
    obj.type === "api-request" &&
    (obj.querySource === undefined || obj.querySource === "repl_main_thread") &&
    obj.params &&
    typeof obj.params === "object";

  let thinkingLevel: string | undefined;
  if (needThinking) {
    let t: string | undefined;
    if (obj.type === "thinking_level_change") {
      t = typeof obj.thinkingLevel === "string" ? obj.thinkingLevel : typeof obj.level === "string" ? obj.level : undefined;
    } else if (isMainApiRequest && typeof obj.params.output_config?.effort === "string") {
      t = obj.params.output_config.effort;
    } else if (obj.thinkingMetadata && typeof obj.thinkingMetadata === "object") {
      if (obj.thinkingMetadata.disabled === true) {
        t = "off";
      } else if (typeof obj.thinkingMetadata.level === "string") {
        t = obj.thinkingMetadata.level;
      } else if (typeof obj.thinkingMetadata.effort === "string") {
        t = obj.thinkingMetadata.effort;
      }
    } else if (typeof obj.perTurnEffort === "string") {
      t = obj.perTurnEffort;
    } else if (typeof obj.effort === "string") {
      t = obj.effort;
    } else if ((obj.type === "turn_context" || obj.type === "turn_start") && obj.payload && typeof obj.payload === "object") {
      t =
        (typeof obj.payload.reasoning_effort === "string" && obj.payload.reasoning_effort) ||
        (typeof obj.payload.effort === "string" && obj.payload.effort) ||
        (typeof obj.payload.collaboration_mode?.settings?.reasoning_effort === "string" &&
          obj.payload.collaboration_mode.settings.reasoning_effort) ||
        undefined;
    } else if (typeof obj.reasoning_effort === "string") {
      t = obj.reasoning_effort;
    } else if (typeof obj.payload?.reasoning_effort === "string") {
      t = obj.payload.reasoning_effort;
    }
    if (t && t.trim()) thinkingLevel = t.trim().toLowerCase();
  }

  let model: string | undefined;
  if (needModel) {
    let m: string | undefined;
    if (obj.type === "model_change") {
      if (typeof obj.model === "string" && obj.model.trim() && obj.model.trim() !== "<synthetic>") {
        m = obj.model.trim();
      } else if (typeof obj.modelId === "string" && obj.modelId.trim() && obj.modelId.trim() !== "<synthetic>") {
        const mid = obj.modelId.trim();
        const prov = typeof obj.provider === "string" ? obj.provider.trim() : "";
        m = prov && !mid.startsWith(`${prov}/`) ? `${prov}/${mid}` : mid;
      }
    } else if (isMainApiRequest && typeof obj.params.model === "string" && obj.params.model.trim() && obj.params.model.trim() !== "<synthetic>") {
      m = obj.params.model.trim();
    } else if (typeof obj.requestedModel === "string" && obj.requestedModel.trim() && obj.requestedModel.trim() !== "<synthetic>") {
      m = obj.requestedModel.trim();
    } else if (typeof obj.message?.model === "string" && obj.message.model.trim() && obj.message.model.trim() !== "<synthetic>") {
      m = obj.message.model.trim();
    } else if ((obj.type === "turn_context" || obj.type === "turn_start") && obj.payload && typeof obj.payload === "object") {
      const pm =
        (typeof obj.payload.model === "string" && obj.payload.model) ||
        (typeof obj.payload.collaboration_mode?.settings?.model === "string" && obj.payload.collaboration_mode.settings.model) ||
        "";
      if (pm.trim() && pm.trim() !== "<synthetic>") m = pm.trim();
    } else if (typeof obj.model === "string" && obj.model.trim() && obj.model.trim() !== "<synthetic>") {
      m = obj.model.trim();
    }
    if (m) {
      const clean = stripModelEffortSuffix(m);
      const explicitEffort = extractModelExplicitEffort(m);
      if (clean) {
        model = clean;
        if (thinkingLevel === undefined && needThinking && explicitEffort) thinkingLevel = explicitEffort;
      }
    }
  }

  return { model, thinkingLevel };
}

const JSONL_META_KEY_RE =
  /"(?:model"|modelId"|requestedModel"|thinking|effort"|perTurnEffort"|reasoning_effort"|queue-operation")/g;

function parseJsonlTailText(text: string): {
  model?: string;
  thinkingLevel?: string;
  queuedItems?: string[];
  hasQueueOp: boolean;
} {
  if (!text) return { hasQueueOp: false };
  let hasQueueOp = false;
  let model: string | undefined;
  let thinkingLevel: string | undefined;
  let queuedItems: string[] | undefined;

  // Single-pass key-jump scan: detects `"queue-operation"` AND locates metadata lines in one
  // C++ regex pass over the 64 KiB tail without splitting into hundreds of strings.
  JSONL_META_KEY_RE.lastIndex = 0;
  let matchSpans: number[] | null = null;
  let lastLineEnd = -1;
  let m: RegExpExecArray | null;
  while ((m = JSONL_META_KEY_RE.exec(text)) !== null) {
    if (m[0] === '"queue-operation"') {
      hasQueueOp = true;
      break;
    }
    const pos = m.index;
    if (pos < lastLineEnd) continue;
    const lineStart = text.lastIndexOf("\n", pos) + 1;
    let lineEnd = text.indexOf("\n", pos);
    if (lineEnd < 0) lineEnd = text.length;
    if (text.slice(pos, lineEnd).includes('"queue-operation"')) {
      hasQueueOp = true;
      break;
    }
    lastLineEnd = lineEnd;
    JSONL_META_KEY_RE.lastIndex = lineEnd;
    if (matchSpans === null) matchSpans = [];
    matchSpans.push(lineStart, lineEnd);
  }

  if (!hasQueueOp) {
    if (matchSpans !== null) {
      for (let i = matchSpans.length - 2; i >= 0; i -= 2) {
        let s = matchSpans[i]!;
        let e = matchSpans[i + 1]!;
        while (s < e && text.charCodeAt(s) <= 32) s += 1;
        while (e > s && text.charCodeAt(e - 1) <= 32) e -= 1;
        if (s >= e || text.charCodeAt(s) !== 123 /* '{' */) continue;
        let obj: Record<string, any>;
        try {
          obj = JSON.parse(text.slice(s, e)) as Record<string, any>;
        } catch {
          continue;
        }
        if (!obj || typeof obj !== "object") continue;
        const got = extractMetaFromParsedJsonlObject(obj, model === undefined, thinkingLevel === undefined);
        if (model === undefined && got.model !== undefined) model = got.model;
        if (thinkingLevel === undefined && got.thinkingLevel !== undefined) thinkingLevel = got.thinkingLevel;
        if (model !== undefined && thinkingLevel !== undefined) break;
      }
    }
  } else {
    // Single forward pass for both queue-operation reconstruction and latest model/thinking extraction.
    const lines = text.split(/\r?\n/);
    const queue: string[] = [];
    for (let i = 0; i < lines.length; i += 1) {
      const raw = lines[i]?.trim();
      if (!raw || !raw.startsWith("{")) continue;
      const mayMeta = lineMayContainMeta(raw);
      const mayQueue = raw.includes('"queue-operation"') || (queue.length > 0 && raw.includes('"user"'));
      if (!mayMeta && !mayQueue) continue;
      let obj: Record<string, any>;
      try {
        obj = JSON.parse(raw) as Record<string, any>;
      } catch {
        continue;
      }
      if (!obj || typeof obj !== "object") continue;
      if (mayMeta) {
        const got = extractMetaFromParsedJsonlObject(obj, true, true);
        if (got.model !== undefined) model = got.model;
        if (got.thinkingLevel !== undefined) thinkingLevel = got.thinkingLevel;
      }
      if (obj.type === "queue-operation") {
        const op = typeof obj.operation === "string" ? obj.operation : "";
        const content = extractTranscriptMessageText(obj.content);
        if (op === "enqueue") {
          if (content && !isSyntheticQueueText(content)) queue.push(content);
        } else if (op === "dequeue" || op === "pop") {
          if (content) {
            const idx = queue.findIndex((q) => q === content || sameMessage(q, content));
            if (idx >= 0) queue.splice(idx, 1);
            else queue.shift();
          } else {
            queue.shift();
          }
        } else if (op === "remove") {
          if (content) {
            const idx = queue.findLastIndex((q) => q === content || sameMessage(q, content));
            if (idx >= 0) queue.splice(idx, 1);
          } else {
            queue.pop();
          }
        } else if (op === "popAll" || op === "clear") {
          queue.length = 0;
        }
      } else if (obj.type === "user" && !obj.isMeta && !obj.isSidechain && queue.length > 0) {
        const userText = extractTranscriptMessageText(obj.message?.content ?? obj.content);
        if (userText && !isSyntheticQueueText(userText)) {
          const idx = queue.findIndex((q) => q === userText || sameMessage(q, userText));
          if (idx >= 0) queue.splice(idx, 1);
        }
      }
    }
    if (queue.length > 0) queuedItems = queue.slice(-20);
  }

  return {
    ...(model ? { model } : {}),
    ...(thinkingLevel ? { thinkingLevel } : {}),
    ...(queuedItems ? { queuedItems } : {}),
    hasQueueOp,
  };
}

// A turn can be followed by many blocks of tool output. Buffer only a split
// line, with the same ceiling as full transcript reads. Never parse fragments
// of an over-limit line or join fields from different turns.
const TRANSCRIPT_BLOCK_BYTES = 128 * 1024;
function codexTurnReader() {
  const parts: Buffer[] = [];
  let length = 0;
  return (block: Buffer, first: boolean) => {
    let end = block.length;
    while (end > 0) {
      const nl = block.lastIndexOf(10, end - 1);
      const fragment = block.subarray(nl + 1, end);
      length += fragment.length;
      if (nl < 0 && !first) {
        // The caller reuses its read buffer for the next block.
        if (length <= MAX_FULL_TRANSCRIPT_LINE_BYTES) parts.push(Buffer.from(fragment));
        else parts.length = 0;
        break;
      }
      const line = length > MAX_FULL_TRANSCRIPT_LINE_BYTES ? null
        : parts.length ? Buffer.concat([fragment, ...parts.reverse()], length) : fragment;
      length = 0;
      parts.length = 0;
      end = nl;
      if (!line || !(line.includes('"turn_context"') || line.includes('"turn_start"'))) continue;
      try {
        const item = JSON.parse(line.toString("utf8"));
        if (item?.type !== "turn_context" && item?.type !== "turn_start") continue;
        const meta = extractMetaFromParsedJsonlObject(item, true, true);
        if (meta.model) return meta;
      } catch { /* incomplete append or malformed JSONL */ }
    }
    return undefined;
  };
}

async function latestCodexTurn(fh: Awaited<ReturnType<typeof openAsync>>, size: number, previousSize = 0) {
  const scan = codexTurnReader();
  const buffer = Buffer.allocUnsafe(Math.min(TRANSCRIPT_BLOCK_BYTES, size));
  while (size > 0) {
    const count = Math.min(size, buffer.length);
    size -= count;
    const { bytesRead } = await fh.read(buffer, 0, count, size);
    if (bytesRead !== count) throw new Error("Transcript changed during read");
    // Include any unfinished line from the previous append, even when the
    // split fell in the middle of the type name or a UTF-8 character.
    const block = buffer.subarray(0, count);
    const boundary = size < previousSize ? block.lastIndexOf(10, previousSize - size - 1) : -1;
    const turn = scan(block.subarray(boundary + 1), size === 0 || boundary >= 0);
    if (turn || boundary >= 0) return turn;
  }
  return undefined;
}

export async function readCodexSessionTurn(path: string) {
  const fh = await openAsync(path, "r");
  try {
    const st = await fh.stat();
    return st.isFile() ? await latestCodexTurn(fh, st.size) : undefined;
  } finally {
    await fh.close();
  }
}

const MAX_OVERSIZED_TAIL_LOOKBACK_STEPS = 16;
const REUSABLE_SYNC_TAIL_BUF = Buffer.allocUnsafe(DEFAULT_TRANSCRIPT_TAIL_BYTES);

function readCompleteTailTextSync(fd: number, size: number, maxBytes: number): string {
  const start = Math.max(0, size - maxBytes);
  const len = size - start;
  const buf = len <= REUSABLE_SYNC_TAIL_BUF.length ? REUSABLE_SYNC_TAIL_BUF : Buffer.allocUnsafe(len);
  const bytesRead = readSync(fd, buf, 0, len, start);
  let text = buf.toString("utf8", 0, bytesRead);
  if (start === 0) return text;
  const nl = text.indexOf("\n");
  if (nl >= 0) return text.slice(nl + 1);

  // EB-20: final line exceeds `maxBytes` (>64 KiB) — walk backward to find the previous newline
  // and read a complete preceding slice so model, thinkingLevel, and queuedItems are preserved.
  let scanEnd = start;
  for (let step = 0; step < MAX_OVERSIZED_TAIL_LOOKBACK_STEPS && scanEnd > 0; step += 1) {
    const chunkStart = Math.max(0, scanEnd - maxBytes);
    const chunkLen = scanEnd - chunkStart;
    const chunkBuf = chunkLen <= REUSABLE_SYNC_TAIL_BUF.length ? REUSABLE_SYNC_TAIL_BUF : Buffer.allocUnsafe(chunkLen);
    const got = readSync(fd, chunkBuf, 0, chunkLen, chunkStart);
    if (got <= 0) break;
    const lastNl = chunkBuf.lastIndexOf(0x0a, got - 1);
    if (lastNl >= 0) {
      const prevEnd = chunkStart + lastNl + 1;
      const winStart = Math.max(0, prevEnd - maxBytes);
      const winLen = prevEnd - winStart;
      const winBuf = winLen <= REUSABLE_SYNC_TAIL_BUF.length ? REUSABLE_SYNC_TAIL_BUF : Buffer.allocUnsafe(winLen);
      const winRead = readSync(fd, winBuf, 0, winLen, winStart);
      let prevText = winBuf.toString("utf8", 0, winRead);
      if (winStart > 0) {
        const firstNl = prevText.indexOf("\n");
        prevText = firstNl >= 0 ? prevText.slice(firstNl + 1) : "";
      }
      return prevText;
    }
    scanEnd = chunkStart;
  }
  return "";
}

async function readCompleteTailTextAsync(
  fh: Awaited<ReturnType<typeof openAsync>>,
  size: number,
  maxBytes: number,
): Promise<string> {
  const start = Math.max(0, size - maxBytes);
  const len = size - start;
  const buf = Buffer.allocUnsafe(len);
  const { bytesRead } = await fh.read(buf, 0, len, start);
  let text = buf.subarray(0, bytesRead).toString("utf8");
  if (start === 0) return text;
  const nl = text.indexOf("\n");
  if (nl >= 0) return text.slice(nl + 1);

  // EB-20 async equivalent: step back past an oversized (>64 KiB) final line.
  let scanEnd = start;
  for (let step = 0; step < MAX_OVERSIZED_TAIL_LOOKBACK_STEPS && scanEnd > 0; step += 1) {
    const chunkStart = Math.max(0, scanEnd - maxBytes);
    const chunkLen = scanEnd - chunkStart;
    const chunkBuf = Buffer.allocUnsafe(chunkLen);
    const { bytesRead: got } = await fh.read(chunkBuf, 0, chunkLen, chunkStart);
    if (got <= 0) break;
    const lastNl = chunkBuf.lastIndexOf(0x0a, got - 1);
    if (lastNl >= 0) {
      const prevEnd = chunkStart + lastNl + 1;
      const winStart = Math.max(0, prevEnd - maxBytes);
      const winLen = prevEnd - winStart;
      const winBuf = Buffer.allocUnsafe(winLen);
      const { bytesRead: winRead } = await fh.read(winBuf, 0, winLen, winStart);
      let prevText = winBuf.subarray(0, winRead).toString("utf8");
      if (winStart > 0) {
        const firstNl = prevText.indexOf("\n");
        prevText = firstNl >= 0 ? prevText.slice(firstNl + 1) : "";
      }
      return prevText;
    }
    scanEnd = chunkStart;
  }
  return "";
}

/**
 * Reads the trailing slice of a session JSONL file (`model`, `thinkingLevel`,
 * and any still-pending `queue-operation` entries not yet dequeued/committed).
 */
export function readJsonlModelAndThinkingTail(
  rawPath: string,
  maxBytes = DEFAULT_TRANSCRIPT_TAIL_BYTES,
  codex = false,
): { model?: string; thinkingLevel?: string; queuedItems?: string[] } {
  const filePath = resolveTranscriptPath(rawPath);
  if (!filePath) return {};

  try {
    const fd = openSync(filePath, "r");
    try {
      const st = fstatSync(fd);
      if (!st.isFile() || st.size <= 0) return {};
      if (codex) {
        const scan = codexTurnReader();
        const buf = Buffer.allocUnsafe(Math.min(st.size, TRANSCRIPT_BLOCK_BYTES));
        let end = st.size;
        while (end > 0) {
          const count = Math.min(end, buf.length);
          end -= count;
          if (readSync(fd, buf, 0, count, end) !== count) return {};
          const turn = scan(buf.subarray(0, count), end === 0);
          if (turn) return turn;
        }
        return {};
      }
      const text = readCompleteTailTextSync(fd, st.size, maxBytes);
      const { model, thinkingLevel: tailThinking, queuedItems } = parseJsonlTailText(text);
      const thinkingLevel = tailThinking ?? (st.size > maxBytes ? readJsonlHeadThinkingFromFd(fd, st.size) : undefined);
      return { ...(model ? { model } : {}), ...(thinkingLevel ? { thinkingLevel } : {}), ...(queuedItems ? { queuedItems } : {}) };
    } finally {
      closeSync(fd);
    }
  } catch {
    return {};
  }
}

/**
 * Reads the local Uniflo daemon (read-only) to turn raw terminals into
 * readable conversations: title, model, cost and the event timeline.
 */
export class UnifloAdapter {
  sessions: UnifloSession[] = [];
  /** parent session key -> [all children, working children] from the recent list. */
  childCounts = new Map<string, [number, number]>();
  private base: string;
  private token: string | undefined;
  private timer: NodeJS.Timeout | null = null;
  private onChange: () => void = () => {};
  private onLiveToolCall?: (sessionKey: string, ev: ConvEvent) => void;
  private parentBySession = new Map<string, string>();
  /** parent session key -> (child session key -> status) for live + periodic subagent counts. */
  private childByParent = new Map<string, Map<string, "idle" | "work">>();
  private workerIdentities = new AntigravityWorkerIdentity();
  private sessionUsageCache = new SessionUsageSwrCache<NonNullable<AgentUsageReport["session"]> & Pick<AgentUsageReport, "model" | "models">>();
  /** Full sub-session records hydrated by `is:sub` + live SSE `session` frames for O(1) in-memory `children()`. */
  private subSessionsByKey = new Map<string, UnifloSession>();
  /** True once `is:sub` has been loaded while live SSE tracking is active. */
  private subSessionsLoaded = false;
  /** True when the last global `is:sub` snapshot hit `SUB_SESSIONS_GLOBAL_LIMIT` and may be incomplete. */
  private subSessionsTruncated = false;
  private lastSubRefreshAt = 0;
  private lastNamedRefreshAt = 0;
  /** Sessions named by a running agent (see SessionHints) that the recent list doesn't hold. */
  private named = new Map<string, UnifloSession>();
  /** Named keys being fetched or backing off exponentially (`1s -> 2s -> 4s -> 8s -> 15s -> 30s -> 60s`). */
  private namedWait = new NamedSessionBackoff();
  private discoveryCoalescer = new SessionDiscoveryCoalescer();
  private liveRootSeq = 0;
  private liveRootsByKey = new Map<string, { session: UnifloSession; seq: number }>();
  /**
   * True while Uniflo's live stream (`/v1/stream`) is connected: a new event reaches the
   * listeners as soon as Uniflo has indexed it, and polling only has to recover.
   */
  live = false;
  private liveAbort: AbortController | null = null;
  private liveBackoff = LIVE_RECONNECT_INITIAL_MS;
  private missing = new MissingSessionRevisions(EVENTS_FAILURE_STATE_MAX);
  private readonly ancestry = new Map<string, Promise<LineageGrant | null>>();
  private readonly lineage = new SessionLineage(SUB_SESSIONS_GLOBAL_LIMIT);
  onMissingBackgroundSession?: (key: string) => void;
  onSessionDiscovered?: (sessionKey: string, harness?: string) => void;
  onChildrenChanged?: (parentKey: string) => void;
  private liveListeners = new Map<string, Set<LiveListener>>();
  /** Every session of the last list (children too) -> the parts of it agents show (`sessionSig`). */
  private known = new Map<string, string>();
  private soonTimer: NodeJS.Timeout | null = null;
  private lastRefresh = 0;
  private refreshing = false;
  private refreshInFlight: Promise<void> | null = null;
  private refreshAgain = false;
  private bindingReady?: Promise<void>;
  private releaseBindings?: () => void;
  /**
   * When true (enabled automatically by `start()` and by `Host`), `enrich()` stays pure in-memory
   * and schedules throttled async incremental tail reads instead of blocking the event loop with sync FS I/O.
   */
  asyncTranscriptMeta = false;
  private transcriptMetaCache = new Map<
    string,
    {
      updatedAt: number;
      mtimeMs?: number;
      size?: number;
      ino?: number;
      source?: string;
      lastReadOffset?: number;
      lastAsyncCheckAt?: number;
      hasQueueOp?: boolean;
      model?: string;
      thinkingLevel?: string;
      queuedItems?: string[];
    }
  >();
  private transcriptMetaInflight = new Set<string>();
  /** Recent per-session command echo for live SSE `<local-command-stdout>` title coalescing (bounded LRU). */
  private recentCommandBySession = new Map<string, { label: string; ts: number; isModelCmd: boolean; id: string; pos?: string }>();
  private recentModelsCache = new Map<string, { at: number; models: string[] }>();
  private recentModelsInflight = new Map<string, Promise<string[]>>();
  /** Bounded hot-read cache + single-flight map + epoch guard for `events()` (invalidated instantly on SSE). */
  private eventsCache = new Map<
    string,
    {
      at: number;
      limit: number;
      result: { events: ConvEvent[]; more: boolean; nextBefore: string | null };
      history?: { token: symbol; revision?: string };
    }
  >();
  private eventsFlights = new UnifloEventsFlightCoordinator<{ events: ConvEvent[]; more: boolean; nextBefore: string | null }>();
  private childrenToolEpoch = new Map<string, number>();
  /** Bounded per-`sessionKey` consecutive 5xx/timeout failure cooldown backoff preventing retry storms. */
  private eventsFailureState = new Map<
    string,
    { consecutive: number; cooldownUntil: number; lastError: string }
  >();
  /** Separate LRU cache & single-flight map for immutable `before` history pages (survives live SSE head ticks). */
  private readonly historyCoalescer = new HistoryPageCoalescer(HISTORY_EVENTS_CACHE_MAX);
  requestTimeoutMs = UNIFLO_GET_TIMEOUT_MS;
  eventsFailureCooldownBaseMs = EVENTS_FAILURE_COOLDOWN_BASE_MS;
  staleIfErrorMaxAgeMs = UNIFLO_EVENTS_STALE_IF_ERROR_MAX_AGE_MS;
  staleBackgroundRefreshDelayMs = UNIFLO_EVENTS_STALE_BG_REFRESH_DELAY_MS;
  private readonly eventsResilience = new UnifloEventsResilience();
  private readonly interactiveSem = new BoundedUnifloSemaphore(UNIFLO_INTERACTIVE_MAX_CONCURRENCY);
  private readonly backgroundSem = new BoundedUnifloSemaphore(UNIFLO_BACKGROUND_MAX_CONCURRENCY);
  private readonly childrenCache = new ChildrenRosterCache();
  private eventsEpoch = new Map<string, number>();
  private nextEventsEpoch = 0;
  private evictedEventsEpochFloor = 0;
  private globalEventsEpoch = 0;
  private sourcePathCache = new Map<string, string>();
  /** Last numeric sequence number observed on `/v1/stream` SSE for `?since=<seq>` reconnect resume. */
  private lastStreamSeq = 0;
  /** O(1) in-memory causal watermark per session (`id` + monotonic numeric `pos`) for zero-I/O `terminal.send` anchoring. */
  private latestWatermarkBySession = new Map<string, { eventId?: string; pos?: number; ts?: number }>();
  /** Bounded per-session first-seen finalized event IDs (BARGEIN-03: prevents rewritten SSE `pos` from clobbering canonical `dedupe_events` `pos`). */
  private seenWatermarkEventIds = new Map<string, Set<string>>();
  /** Bounded per-session earliest `pos` seen on `partial: true` frames so a later finalized rewrite anchors at first-seen `pos`. */
  private partialWatermarkFirstPos = new Map<string, Map<string, number>>();

  constructor(base = process.env.UNIFLO_URL ?? "http://127.0.0.1:7311", token = process.env.UNIFLO_TOKEN) {
    this.base = base.replace(/\/+$/, "");
    this.token = token;
  }

  /** Optional hooks for `/v1/stream` disconnect recovery and adaptive off-thread JSON parse threshold. */
  onStreamDisconnected?: () => void;
  jsonWorkerOffloadBytes?: () => number;

  get baseUrl(): string {
    return this.base;
  }

  get authToken(): string | undefined {
    return this.token;
  }

  async available(): Promise<boolean> {
    try {
      const r = await this.get("/v1/health");
      return r?.ok === true;
    } catch {
      return false;
    }
  }

  /** `uniflo --version` describes the file, not the daemon already serving this socket. */
  async runningVersion(): Promise<string | undefined> {
    const health = await this.get("/v1/health").catch(() => undefined);
    return health?.ok === true && typeof health.version === "string" ? health.version.trim() || undefined : undefined;
  }

  start(onChange: () => void, onLiveToolCall?: (sessionKey: string, ev: ConvEvent) => void): void {
    this.asyncTranscriptMeta = true;
    this.onChange = onChange;
    this.onLiveToolCall = onLiveToolCall;
    void this.refresh();
    this.timer = setInterval(() => {
      const refreshIntervalMs = this.hasWorkingSubagents() ? 5_000 : 20_000;
      if (this.live && Date.now() - this.lastRefresh < refreshIntervalMs) return;
      void this.refresh();
    }, 5_000);
    this.liveAbort = new AbortController();
    void this.watch(this.liveAbort.signal);
  }

  /** Clears named-session lookup backoff after `/clear`, `/new`, or `/resume` so rotated sessions bind promptly. */
  clearNamedNegativeCache(key?: string): void {
    this.namedWait.clear(key);
    if (key) this.named.delete(key);
  }

  /** Public trigger for a prompt session-list refresh (e.g. immediately after `/clear`, `/new`, or `/resume`). */
  triggerRefreshSoon(force = false): void {
    if (force) {
      if (this.soonTimer) {
        clearTimeout(this.soonTimer);
        this.soonTimer = null;
      }
      if (!this.timer) {
        void this.refresh();
        return;
      }
      this.soonTimer = setTimeout(() => {
        this.soonTimer = null;
        void this.refresh();
      }, 150);
      this.soonTimer.unref?.();
      return;
    }
    this.refreshSoon();
  }

  /** Resolves a subagent/child session key to its root parent session key without cycles. */
  rootSessionKey(sessionKey: string): string {
    let cur = sessionKey;
    const visited = new Set<string>([cur]);
    for (let depth = 0; depth < 32; depth += 1) {
      const parent = this.parentBySession.get(cur);
      if (!parent || visited.has(parent)) break;
      visited.add(parent);
      cur = parent;
    }
    return cur;
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (this.soonTimer) clearTimeout(this.soonTimer);
    this.soonTimer = null;
    this.sessionUsageCache.clear();
    this.liveAbort?.abort();
    this.liveAbort = null;
    this.live = false;
    this.lastStreamSeq = 0;
    this.subSessionsLoaded = false;
    this.subSessionsTruncated = false;
    this.lastSubRefreshAt = 0;
    this.workerIdentities.clear();
    this.childrenCache.clear();
    this.namedWait.clear();
    this.missing.clear();
    this.ancestry.clear();
    this.lineage.clear();
    this.eventsCache.clear();
    this.eventsFlights.clear();
    this.childrenToolEpoch.clear();
    this.eventsFailureState.clear();
    this.eventsResilience.clear();
    this.historyCoalescer.clear();
    this.globalEventsEpoch = ++this.nextEventsEpoch;
    this.eventsEpoch.clear();
    this.sourcePathCache.clear();
    this.latestWatermarkBySession.clear();
    this.seenWatermarkEventIds.clear();
    this.partialWatermarkFirstPos.clear();
    destroyLoopbackAgentSocketsForBase(LOOPBACK_HTTP_AGENT, this.base);
    destroyLoopbackAgentSocketsForBase(LOOPBACK_BACKGROUND_HTTP_AGENT, this.base);
  }

  private getOrCreateSeenWatermarkSet(sessionKey: string): Set<string> {
    let seen = this.seenWatermarkEventIds.get(sessionKey);
    if (seen) {
      this.seenWatermarkEventIds.delete(sessionKey);
      this.seenWatermarkEventIds.set(sessionKey, seen);
      return seen;
    }
    seen = new Set<string>();
    this.seenWatermarkEventIds.set(sessionKey, seen);
    if (this.seenWatermarkEventIds.size > MAX_WATERMARK_SESSIONS) {
      const oldest = this.seenWatermarkEventIds.keys().next().value;
      if (oldest !== undefined) this.seenWatermarkEventIds.delete(oldest);
    }
    return seen;
  }

  private rememberSeenWatermarkId(sessionKey: string, id: string): void {
    const seen = this.getOrCreateSeenWatermarkSet(sessionKey);
    if (seen.has(id)) return;
    seen.add(id);
    if (seen.size > MAX_SEEN_WATERMARK_IDS_PER_SESSION) {
      const oldest = seen.values().next().value;
      if (oldest !== undefined) seen.delete(oldest);
    }
  }

  private recordPartialWatermarkPos(sessionKey: string, id: string, pos: number): void {
    let byId = this.partialWatermarkFirstPos.get(sessionKey);
    if (!byId) {
      byId = new Map<string, number>();
      this.partialWatermarkFirstPos.set(sessionKey, byId);
      if (this.partialWatermarkFirstPos.size > MAX_WATERMARK_SESSIONS) {
        const oldest = this.partialWatermarkFirstPos.keys().next().value;
        if (oldest !== undefined) this.partialWatermarkFirstPos.delete(oldest);
      }
    }
    const existing = byId.get(id);
    if (existing === undefined || pos < existing) {
      byId.set(id, pos);
      if (byId.size > MAX_SEEN_WATERMARK_IDS_PER_SESSION) {
        const oldest = byId.keys().next().value;
        if (oldest !== undefined) byId.delete(oldest);
      }
    }
  }

  /**
   * Updates the in-memory O(1) causal watermark (`eventId` + numeric `pos`) for `sessionKey`.
   * BARGEIN-03: ignores `usage` and `partial` frames, and ignores already-seen event IDs on
   * incremental SSE updates so rewritten SSE `pos` values can never clobber HTTP `/events`
   * (`dedupe_events`) first-seen `pos`.
   */
  recordSessionWatermark(
    sessionKey: string,
    ev: { id?: unknown; pos?: unknown; ts?: unknown; kind?: unknown; partial?: unknown },
    opts?: { allowRegression?: boolean },
  ): void {
    if (!sessionKey) return;
    if (ev.kind === "usage") return;
    const id = typeof ev.id === "string" && ev.id.trim() ? ev.id.trim() : undefined;
    const rawPos = parseConvPos(ev.pos);
    if (ev.partial === true) {
      if (id && rawPos !== null) this.recordPartialWatermarkPos(sessionKey, id, rawPos);
      return;
    }
    const ts = typeof ev.ts === "number" && Number.isFinite(ev.ts) && ev.ts > 0 ? ev.ts : undefined;
    if (!id && rawPos === null) return;

    let pos = rawPos;
    if (id) {
      const partialMap = this.partialWatermarkFirstPos.get(sessionKey);
      const firstPartialPos = partialMap?.get(id);
      if (firstPartialPos !== undefined) {
        partialMap?.delete(id);
        if (pos === null || firstPartialPos < pos) pos = firstPartialPos;
      }
      if (!opts?.allowRegression) {
        const seen = this.seenWatermarkEventIds.get(sessionKey);
        if (seen?.has(id)) return;
      }
      this.rememberSeenWatermarkId(sessionKey, id);
    }

    const prev = this.latestWatermarkBySession.get(sessionKey);
    if (prev && !opts?.allowRegression) {
      if (pos !== null && prev.pos !== undefined && pos < prev.pos) return;
      if (pos === null && prev.pos !== undefined && id && prev.eventId && ts !== undefined && prev.ts !== undefined && ts < prev.ts) {
        return;
      }
    }
    const nextPos = pos !== null ? pos : opts?.allowRegression ? undefined : prev?.pos;
    const nextEventId = id ?? (opts?.allowRegression ? undefined : prev?.eventId);
    const nextTs = ts ?? (opts?.allowRegression ? undefined : prev?.ts);
    this.latestWatermarkBySession.delete(sessionKey);
    this.latestWatermarkBySession.set(sessionKey, {
      ...(nextEventId ? { eventId: nextEventId } : {}),
      ...(nextPos !== undefined ? { pos: nextPos } : {}),
      ...(nextTs !== undefined ? { ts: nextTs } : {}),
    });
    if (this.latestWatermarkBySession.size > MAX_WATERMARK_SESSIONS) {
      const oldest = this.latestWatermarkBySession.keys().next().value;
      if (oldest !== undefined) {
        this.latestWatermarkBySession.delete(oldest);
        this.seenWatermarkEventIds.delete(oldest);
        this.partialWatermarkFirstPos.delete(oldest);
      }
    }
  }

  /** Clears the cached causal watermark for `sessionKey` (e.g. after `/clear` or empty reset). */
  clearSessionWatermark(sessionKey?: string): void {
    if (!sessionKey) return;
    this.latestWatermarkBySession.delete(sessionKey);
    this.seenWatermarkEventIds.delete(sessionKey);
    this.partialWatermarkFirstPos.delete(sessionKey);
    const resolved = this.named.get(sessionKey)?.key;
    if (resolved && resolved !== sessionKey) {
      this.latestWatermarkBySession.delete(resolved);
      this.seenWatermarkEventIds.delete(resolved);
      this.partialWatermarkFirstPos.delete(resolved);
    }
  }

  /**
   * Synchronous O(1) in-memory lookup of the latest known Uniflo event ID & monotonic numeric `pos`
   * for `sessionKey` (zero disk/HTTP I/O; called right before PTY injection in `terminal.send`).
   */
  getSessionCausalWatermark(sessionKey: string): { baselineEventId?: string; baselinePos?: number } | null {
    if (!sessionKey) return null;
    const resolvedKey = this.named.get(sessionKey)?.key ?? sessionKey;
    const direct =
      this.latestWatermarkBySession.get(resolvedKey) ??
      (resolvedKey !== sessionKey ? this.latestWatermarkBySession.get(sessionKey) : undefined);
    if (direct && (direct.eventId || direct.pos !== undefined)) {
      return {
        ...(direct.eventId ? { baselineEventId: direct.eventId } : {}),
        ...(direct.pos !== undefined ? { baselinePos: direct.pos } : {}),
      };
    }
    // Fallback to any hot cached page in `eventsCache` (still pure in-memory O(cache<=32)).
    const prefixes = resolvedKey !== sessionKey ? [`${resolvedKey}\0`, `${sessionKey}\0`] : [`${sessionKey}\0`];
    let bestId: string | undefined;
    let bestPos: number | undefined;
    for (const [k, entry] of this.eventsCache) {
      if (!prefixes.some((p) => k.startsWith(p))) continue;
      const evs = entry.result.events;
      if (!evs.length) continue;
      for (let i = evs.length - 1; i >= 0; i -= 1) {
        const e = evs[i]!;
        if (e.partial === true) continue;
        const p = parseConvPos(e.pos);
        if (p !== null && (bestPos === undefined || p >= bestPos)) {
          bestPos = p;
          bestId = e.id;
          break;
        }
        if (!bestId && e.id) bestId = e.id;
      }
    }
    if (!bestId && bestPos === undefined) return null;
    return {
      ...(bestId ? { baselineEventId: bestId } : {}),
      ...(bestPos !== undefined ? { baselinePos: bestPos } : {}),
    };
  }

  /** The projected RPC head and raw page must advance through the same revisions. */
  sessionRevision(key: string): number {
    return Math.max(this.globalEventsEpoch, this.eventsEpoch.get(key) ?? this.evictedEventsEpochFloor);
  }

  /** Invalidates any cached hot pages and in-flight writes for `sessionKey` (called on live SSE events). */
  invalidateSessionEventsCache(sessionKey: string): void {
    if (!sessionKey) return;
    this.eventsEpoch.set(sessionKey, ++this.nextEventsEpoch);
    if (this.eventsEpoch.size > 256) {
      const oldest = this.eventsEpoch.keys().next().value;
      if (oldest !== undefined) {
        // Map insertion order need not match the order of the latest invalidations.
        this.evictedEventsEpochFloor = Math.max(this.evictedEventsEpochFloor, this.eventsEpoch.get(oldest)!);
        this.eventsEpoch.delete(oldest);
      }
    }
    const prefix = `${sessionKey}\0`;
    for (const k of [...this.eventsCache.keys()]) {
      if (k.startsWith(prefix)) this.eventsCache.delete(k);
    }
    this.eventsFlights.deleteSession(sessionKey);
    this.eventsFailureState.delete(sessionKey);
  }

  /** Only a known alias may map two different keys. Prefixes alone can name siblings. */
  belongsToSession(key: string, eventSession: string): boolean {
    return key === eventSession || this.named.get(key)?.key === eventSession;
  }

  private indexedSession(key: string): UnifloSession | undefined {
    return this.sessions.find(s => s.key === key) ?? this.subSessionsByKey.get(key) ?? this.named.get(key)
      ?? [...this.named.values()].find(s => s.key === key);
  }

  discovery(agent: Agent, pid?: number): (() => void) | null {
    const observe = this.missing.discovery(agent, pid, this.sessions);
    return observe && (() => observe(this.sessions));
  }

  /** A terminal miss invalidates both history and head. A normal live edit, by
   * contrast, only invalidates the head; immutable cursors must keep working. */
  discardMissingSession(key: string, owner?: Agent, pid = owner?.programPid, status: 404 | 410 = 404): void {
    if (!key) return;
    if (this.missing.has(key)) {
      if (owner) this.missing.bind(key, owner, pid);
      return;
    }
    const prior = this.indexedSession(key);
    const aliases = new Set([key]);
    for (const [alias, session] of this.named) if (session.key === key) aliases.add(alias);
    this.missing.forget(key, status, prior, this.latestWatermarkBySession.get(key)?.ts, aliases);
    if (owner) this.missing.bind(key, owner, pid);
    this.sessions = this.sessions.filter(s => s.key !== key);
    if (prior?.parent && prior.key === key) this.recordChildSession({ ...prior, parent: undefined });
    this.known.delete(key);
    this.childrenCache.invalidateParent(key);
    this.ancestry.clear();
    for (const id of aliases) {
      this.named.delete(id);
      this.namedWait.clear(id);
      this.resetSessionEvents(id);
    }
  }

  /** An explicit reset is not a 404: evict both directions and all in-flight
   * writes without blacklisting the underlying session for another terminal. */
  resetSessionEvents(id: string): void {
    if (!id) return;
    this.lineage.revoke(id);
    this.invalidateSessionEventsCache(id);
    this.eventsResilience.evictSession(id);
    for (const failure of this.eventsFailureState.keys()) if (failure.startsWith(id + "\0")) this.eventsFailureState.delete(failure);
    this.clearSessionWatermark(id);
    this.sourcePathCache.delete(id);
    this.recentCommandBySession.delete(id);
    this.transcriptMetaCache.delete(id);
    this.historyCoalescer.deleteForSession(id);
  }

  /** Calls `fn` with each new event of `sessionKey` while the live stream is up; returns the way to stop. */
  onEvents(sessionKey: string, fn: LiveListener): () => void {
    let set = this.liveListeners.get(sessionKey);
    if (!set) this.liveListeners.set(sessionKey, (set = new Set()));
    set.add(fn);
    return () => {
      set.delete(fn);
      if (!set.size && this.liveListeners.get(sessionKey) === set) this.liveListeners.delete(sessionKey);
    };
  }

  /** Follows Uniflo's live stream (server-sent events) until stopped, reconnecting after a drop. */
  private async watch(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      let closeStream: (() => void) | null = null;
      try {
        const streamUrl = `${this.base}/v1/stream${this.lastStreamSeq > 0 ? `?since=${this.lastStreamSeq}` : ""}`;
        const headers: Record<string, string> = {
          Accept: "text/event-stream",
          ...(this.token ? { Authorization: `Bearer ${this.token}` } : {}),
        };
        let status: number;
        let ok: boolean;
        let body: AsyncIterable<Uint8Array> | null;
        if (shouldUseKeepAliveHttp(streamUrl)) {
          const opened = await httpOpenStream(streamUrl, headers, signal);
          closeStream = opened.close;
          status = opened.status;
          ok = opened.ok;
          body = opened.stream;
        } else {
          const res = await fetch(streamUrl, { headers, signal });
          status = res.status;
          ok = res.ok;
          body = (res.body as unknown as AsyncIterable<Uint8Array> | null) ?? null;
        }
        // A cursor can be stale without the endpoint being unavailable. Drop
        // just that cursor; other reads and reconnects keep their own budgets.
        if ((status === 404 || status === 410) && this.lastStreamSeq > 0) {
          this.lastStreamSeq = 0;
          this.liveBackoff = LIVE_RECONNECT_INITIAL_MS;
        }
        if (!ok || !body) throw new Error(`uniflo /v1/stream: ${status}`);
        await consumeLiveStream(body, signal, parseStreamRecord, frame => {
          // An oversized record has no trusted cursor. Recover from a fresh
          // page, not a reconnect that could replay that same record forever.
          if (!frame) this.lastStreamSeq = 0;
          measureHostStage("streamApply", () => this.onLiveFrame(frame ?? { data: { type: "lagged" } }));
        });
      } catch {
        /* down, refused or stopped */
      } finally {
        closeStream?.();
      }
      if (this.live) {
        this.live = false;
        this.subSessionsLoaded = false;
        this.subSessionsTruncated = false;
        // Polling takes over at its quick pace; one look now covers the gap.
        this.wakeAll();
      }
      if (signal.aborted) return;
      this.onStreamDisconnected?.();
      if (signal.aborted) return;
      await new Promise<void>((done) => {
        // EB-21: always remove abort listener when timer completes to prevent MaxListeners leak across backoff cycles.
        const onAbort = () => {
          clearTimeout(t);
          done();
        };
        const t = setTimeout(() => {
          signal.removeEventListener("abort", onAbort);
          done();
        }, this.liveBackoff);
        t.unref?.();
        signal.addEventListener("abort", onAbort, { once: true });
      });
      this.liveBackoff = Math.min(this.liveBackoff * 2, EVENTS_FAILURE_COOLDOWN_MAX_MS);
    }
  }

  private onLiveFrame(frame: string | LiveMessage): void {
    const parsed = typeof frame === "string" ? parseLiveFrame(frame) : frame;
    if (!parsed) return;
    const { frameIdSeq } = parsed;
    const j = parsed.data as { type?: string; seq?: unknown; event?: ConvEvent & Record<string, unknown>; session?: UnifloSession };
    const jsonSeq = typeof j.seq === "number" && Number.isSafeInteger(j.seq) && j.seq >= 0 ? j.seq : undefined;
    const seq = jsonSeq ?? frameIdSeq;
    if (seq !== undefined) {
      // Hello advertises the head BEFORE replaying since+1..head. Advancing
      // directly to head here would discard the entire reconnect backlog.
      if (j.type === "hello") {
        if (!this.lastStreamSeq || seq < this.lastStreamSeq) this.lastStreamSeq = seq;
      } else if (j.type === "event" || j.type === "session" || j.type === "lagged") {
        if (seq <= this.lastStreamSeq && j.type !== "lagged") return;
        this.lastStreamSeq = Math.max(this.lastStreamSeq, seq);
      }
    }
    if (j.type === "hello") {
      this.live = true;
      this.liveBackoff = LIVE_RECONNECT_INITIAL_MS;
      for (const key of this.liveListeners.keys()) this.invalidateSessionEventsCache(key);
      // Whatever came while the stream was down is read once from the page.
      this.wakeAll();
    } else if (j.type === "lagged") {
      // Broadcast ring buffer dropped frames: invalidate hot caches & refresh sessions/streams cleanly.
      this.globalEventsEpoch = ++this.nextEventsEpoch;
      this.eventsCache.clear();
      this.eventsResilience.clear();
      this.recentCommandBySession.clear();
      this.ancestry.clear();
      this.lineage.clear();
      this.eventsFlights.clear();
      this.eventsFailureState.clear();
      this.childrenCache.clear();
      this.childrenToolEpoch.clear();
      this.historyCoalescer.clear();
      this.lastSubRefreshAt = 0;
      this.subSessionsLoaded = false;
      this.subSessionsTruncated = false;
      this.refreshSoon();
      this.wakeAll();
    } else if (j.type === "event" && j.event && typeof j.event.session === "string") {
      const eventSession = j.event.session;
      if (!this.missing.acceptEvent(eventSession, j.event)) return;
      // cleanEvent drops usage from both live and HTTP chat pages.
      if (j.event.kind !== "usage") {
        this.invalidateSessionEventsCache(eventSession);
        this.recordSessionWatermark(eventSession, j.event);
      }
      const targets = new Set<LiveListener>();
      // EB-11: route strictly to exact key match or explicitly resolved short-ID aliases (never arbitrary prefix match!).
      const exactSet = this.liveListeners.get(eventSession);
      if (exactSet) {
        for (const fn of exactSet) targets.add(fn);
      }
      for (const [aliasKey, resolved] of this.named.entries()) {
        if (aliasKey !== eventSession && resolved.key === eventSession) {
          if (j.event.kind !== "usage") this.invalidateSessionEventsCache(aliasKey);
          const aliasSet = this.liveListeners.get(aliasKey);
          if (aliasSet) {
            for (const fn of aliasSet) targets.add(fn);
          }
        }
      }
      const kind = j.event.kind;
      if (kind !== "usage") this.namedWait.clear(eventSession);
      if ((kind === "tool_call" || kind === "tool_result") && this.childByParent.has(eventSession) && isSubagentLifecycleToolName(j.event.name)) {
        this.childrenToolEpoch.set(eventSession, (this.childrenToolEpoch.get(eventSession) ?? 0) + 1);
        this.childrenCache.invalidateParent(eventSession);
      }
      if ((kind === "user_message" || kind === "assistant_message" || kind === "turn_start" || kind === "turn_end") && !this.known.has(eventSession)) {
        this.refreshSoon();
        if (this.discoveryCoalescer.shouldNotify(eventSession)) this.onSessionDiscovered?.(eventSession);
      }
      if (
        (kind === "tool_call" || kind === "user_message" || kind === "assistant_message") &&
        this.parentBySession.has(eventSession)
      ) {
        this.markChildActive(eventSession);
      }
      const needsToolHook = Boolean(
        this.onLiveToolCall &&
          (kind === "tool_call" ||
            kind === "tool_result" ||
            kind === "turn_start" ||
            kind === "turn_end" ||
            kind === "system" ||
            kind === "user_message" ||
            kind === "reasoning" ||
            kind === "assistant_message"),
      );
      if (!targets.size && !needsToolHook) {
        if (kind !== "usage") this.recentCommandBySession.delete(eventSession);
        return;
      }
      let e = sameAsPage(j.event) ? toConvEvent(j.event) : undefined;
      if (e === null) return; // a usage tick or an empty notice: nothing to show
      // Live SSE local-command coalescing: preserve real command name (e.g. "/cost") on `<local-command-stdout>` events.
      if (e && e.kind === "system") {
        const tag = parseSlashCommandTag(e.text);
        const isModelCmd =
          e.subtype === "model_switch" ||
          Boolean(tag && /^\/(?:model|models|switch|effort|thinking|reasoning|reasoning-effort)$/i.test(tag.name));
        if (tag || e.subtype === "model_switch") {
          const label = tag?.full ?? e.summary?.replace(/^命令\s+/, "") ?? "命令";
          if (this.recentCommandBySession.size >= 128 && !this.recentCommandBySession.has(eventSession)) {
            const oldest = this.recentCommandBySession.keys().next().value;
            if (oldest !== undefined) this.recentCommandBySession.delete(oldest);
          }
          this.recentCommandBySession.set(eventSession, {
            label,
            ts: e.ts ?? Date.now(),
            isModelCmd,
            id: e.id,
            pos: e.pos,
          });
        } else if (e.subtype === "command_output" || e.subtype === "command_error") {
          const recent = this.recentCommandBySession.get(eventSession);
          if (recent) {
            this.recentCommandBySession.delete(eventSession);
            const cleanBody = e.text.replace(ANSI_CLEAN_RE, "").trim();
            if (isDismissedCommandOutput(cleanBody)) return;
            const isErr = e.subtype === "command_error" || isCommandErrorOutput(cleanBody);
            e = {
              ...e,
              id: recent.id,
              ts: recent.ts,
              pos: recent.pos ?? e.pos,
              subtype: isErr ? "command_error" : "command_output",
              summary: recent.label,
              text: cleanBody,
            };
          }
        }
      }
      if (!e || e.kind !== "system" || (e.subtype !== "model_switch" && !parseSlashCommandTag(e.text))) {
        this.recentCommandBySession.delete(eventSession);
      }
      const hookEvent = e ?? (needsToolHook && this.onLiveToolCall ? toConvEvent(j.event) : null);
      if (
        hookEvent &&
        (hookEvent.kind === "tool_call" ||
          hookEvent.kind === "tool_result" ||
          hookEvent.kind === "turn_start" ||
          hookEvent.kind === "turn_end" ||
          hookEvent.kind === "user_message" ||
          hookEvent.kind === "reasoning" ||
          (hookEvent.kind === "assistant_message" && hookEvent.partial === true) ||
          (hookEvent.kind === "system" &&
            (hookEvent.subtype === "model_switch" || hookEvent.subtype === "compact"))) &&
        this.onLiveToolCall
      ) {
        this.onLiveToolCall(eventSession, hookEvent);
      }
      if (targets.size) {
        for (const fn of [...targets]) fn(e ?? null);
      }
    } else if (j.type === "session" && j.session?.key) {
      // Apply session updates in-place so matching updates immediately without re-listing `/v1/sessions`.
      this.applyLiveSession(j.session);
    }
  }

  private hasWorkingSubagents(): boolean {
    for (const [, working] of this.childCounts.values()) {
      if (working > 0) return true;
    }
    return false;
  }

  private recomputeSubtreeCount(parentKey: string): void {
    // Set iteration visits newly added children once, including on cyclic input.
    const seen = new Set([parentKey]);
    let working = 0;
    for (const key of seen) {
      const children = this.childByParent.get(key);
      if (!children) continue;
      for (const [child, status] of children) {
        if (seen.has(child)) continue;
        seen.add(child);
        if (status === "work") working++;
      }
    }
    if (seen.size === 1) this.childCounts.delete(parentKey);
    else this.childCounts.set(parentKey, [seen.size - 1, working]);
  }

  /** Full snapshot: count each edge once, then roll completed subtrees up to
   * their parent. Seed in index order so out-of-order children do not reorder the result. */
  private rebuildChildCounts(): void {
    const pending = new Map<string, number>();
    const ready: string[] = [];
    for (const [parent, children] of this.childByParent) {
      let nested = 0;
      let working = 0;
      for (const [child, status] of children) {
        if (this.childByParent.has(child)) nested++;
        if (status === "work") working++;
      }
      this.childCounts.set(parent, [children.size, working]);
      if (nested) pending.set(parent, nested);
      else ready.push(parent);
    }
    for (const child of ready) {
      const parent = this.parentBySession.get(child);
      if (!parent) continue;
      const total = this.childCounts.get(parent)!;
      const [n, working] = this.childCounts.get(child)!;
      total[0] += n;
      total[1] += working;
      const left = pending.get(parent)! - 1;
      if (left) pending.set(parent, left);
      else {
        pending.delete(parent);
        ready.push(parent);
      }
    }

    // Each child has one parent. Only cycles remain, with each attached tree
    // already counted once. Every member sees the same group except itself.
    for (const first of pending.keys()) {
      const cycle = new Set([first]);
      let total = 0;
      let working = 0;
      for (const key of cycle) {
        pending.delete(key);
        const counts = this.childCounts.get(key)!;
        total += counts[0];
        working += counts[1];
        cycle.add(this.parentBySession.get(key)!);
      }
      for (const key of cycle) {
        const self = this.subSessionsByKey.get(key)!.status === "work" ? 1 : 0;
        this.childCounts.set(key, [total - 1, working - self]);
      }
    }
  }

  /** Only a structural change needs a recount. A status change contributes
   * exactly once to each ancestor, never to the changed child itself. */
  private updateAncestors(parent: string, change?: { child: string; delta: number }): void {
    const seen = new Set(change ? [change.child] : []);
    let key: string | undefined = parent;
    while (key && !seen.has(key)) {
      seen.add(key);
      const counts = this.childCounts.get(key);
      if (change && counts) this.childCounts.set(key, [counts[0], counts[1] + change.delta]);
      else this.recomputeSubtreeCount(key);
      key = this.parentBySession.get(key);
    }
  }

  private markChildActive(childKey: string): void {
    const child = this.subSessionsByKey.get(childKey);
    if (child && child.status !== "work" && this.recordChildSession({ ...child, status: "work" })) {
      this.onChange();
    }
  }

  /** Keep the full child record fresh even if the visible counters did not change. */
  private recordChildSession(s: UnifloSession, deferRecompute = false): boolean {
    const { key, parent } = s;
    const prevParent = this.parentBySession.get(key);
    if (this.lineage.observe(key, parent)) {
      this.ancestry.clear();
      this.resetSessionEvents(key);
    }
    if (!prevParent && !parent) return false;
    if (parent === key) return true; // Ignore a self-link but still notify about the incoming session.
    if (prevParent && prevParent !== parent) {
      const previous = this.childByParent.get(prevParent);
      previous?.delete(key);
      if (!previous?.size) this.childByParent.delete(prevParent);
      this.childrenCache.invalidateParent(prevParent);
      this.onChildrenChanged?.(prevParent);
      if (!deferRecompute) this.updateAncestors(prevParent);
    }
    if (!parent) { this.parentBySession.delete(key); this.subSessionsByKey.delete(key); return true; }
    this.childrenCache.invalidateParent(parent);
    if (!deferRecompute) this.onChildrenChanged?.(parent);
    if (prevParent !== parent) this.parentBySession.set(key, parent);
    const prevSub = this.subSessionsByKey.get(key);
    this.subSessionsByKey.set(key, s);
    let children = this.childByParent.get(parent);
    if (!children) { children = new Map(); this.childByParent.set(parent, children); }
    const previous = children.get(key);
    const status = s.status === "work" ? "work" : "idle";
    if (previous === status) return prevSub?.status_reason !== s.status_reason;
    children.set(key, status);
    if (!deferRecompute) this.updateAncestors(parent, previous ? { child: key, delta: status === "work" ? 1 : -1 } : undefined);
    return true;
  }

  private countFailedChildren(parentKey: string): number {
    const seen = new Set([parentKey]);
    let failed = 0;
    for (const key of seen) {
      const children = this.childByParent.get(key);
      if (!children) continue;
      for (const child of children.keys()) {
        if (seen.has(child)) continue;
        seen.add(child);
        if (isFailedSubSession(this.subSessionsByKey.get(child))) failed += 1;
      }
    }
    return failed;
  }

  private liveSessionSig(s: UnifloSession): string {
    return `${s.key}:${s.updated_at}:${s.status}:${s.status_reason ?? ""}:${s.pid ?? ""}:${s.title ?? ""}:${s.usage?.last_context_tokens ?? ""}:${s.usage?.cache_read ?? ""}`;
  }

  private applyLiveSession(s: UnifloSession): void {
    if (!this.missing.accept(s)) return;
    this.namedWait.clear(s.key);
    if (s.parent && this.sessions.some(x => x.key === s.key)) this.sessions = this.sessions.filter(x => x.key !== s.key);
    this.known.set(s.key, sessionSig(s));
    let changed = this.recordChildSession(s);
    let isNewRoot = false;
    if (!s.parent) {
      const existingIdx = this.sessions.findIndex((x) => x.key === s.key);
      isNewRoot = existingIdx < 0;
      const prevEntrySig = existingIdx >= 0 ? this.liveSessionSig(this.sessions[existingIdx]!) : null;
      const nextEntrySig = this.liveSessionSig(s);
      if (prevEntrySig !== nextEntrySig) changed = true;

      const next = this.sessions.filter((x) => x.key !== s.key);
      let idx = next.findIndex((x) => s.updated_at >= x.updated_at);
      if (idx < 0) idx = next.length;
      if (idx < 300) {
        next.splice(idx, 0, s);
        if (next.length > 300) next.length = 300;
        if (idx !== existingIdx) changed = true;
      }
      this.sessions = next;
      this.liveRootsByKey.delete(s.key);
      if (this.liveRootsByKey.size >= 64) { const oldest = this.liveRootsByKey.keys().next().value; if (oldest !== undefined) this.liveRootsByKey.delete(oldest); }
      this.liveRootsByKey.set(s.key, { session: s, seq: ++this.liveRootSeq });
    }
    for (const [key, old] of this.named) {
      if (key !== s.key && old.key !== s.key) continue;
      if (!s.parent && key === s.key) {
        this.named.delete(key);
      } else {
        if (s.parent && this.liveSessionSig(old) !== this.liveSessionSig(s)) changed = true;
        this.named.set(key, s);
      }
    }
    if (isNewRoot && this.discoveryCoalescer.shouldNotify(s.key)) this.onSessionDiscovered?.(s.key, s.harness);
    if (changed) this.onChange();
  }

  private wakeAll(): void {
    for (const set of this.liveListeners.values()) for (const fn of [...set]) fn(null);
  }

  private refreshSoon(): void {
    if (this.soonTimer || !this.timer) return;
    this.soonTimer = setTimeout(() => {
      this.soonTimer = null;
      void this.refresh();
    }, Math.max(250, this.lastRefresh + 2000 - Date.now()));
    this.soonTimer.unref?.();
  }

  /**
   * Refreshes the Uniflo root/subagent session snapshot.
   * Concurrent callers coalesce onto the in-flight single-flight refresh and await
   * its completion so callers immediately observe the updated `this.sessions`.
   */
  refresh(opts?: { urgentBinding?: boolean }): Promise<void> {
    if (this.refreshInFlight) {
      if (Date.now() - this.lastRefresh >= 250) this.refreshAgain = true;
      return this.refreshInFlight;
    }
    this.refreshing = true;
    this.bindingReady = new Promise<void>(done => { this.releaseBindings = done; });
    this.lastRefresh = Date.now();
    let pass: Promise<void> | null = null;
    pass = (async () => {
      try {
        await this.refreshOnce(Boolean(opts?.urgentBinding));
      } finally {
        this.releaseBindings?.();
        this.bindingReady = this.releaseBindings = undefined;
        this.refreshing = false;
        if (this.refreshInFlight === pass) this.refreshInFlight = null;
        if (this.refreshAgain) { this.refreshAgain = false; this.refreshSoon(); }
      }
    })();
    this.refreshInFlight = pass;
    return pass;
  }

  /** Binders consume roots and child ownership. Urgent binding refreshes bypass `/v1/usage` background queuing. */
  refreshForBinding(): Promise<void> {
    const all = this.refresh({ urgentBinding: true });
    return this.bindingReady ?? all;
  }

  private async refreshOnce(urgentBinding = false): Promise<void> {
    try {
      const now = Date.now();
      const subRefreshIntervalMs = this.hasWorkingSubagents() ? 5_000 : 20_000;
      const shouldRefreshSubs = this.lastSubRefreshAt === 0 || now - this.lastSubRefreshAt >= subRefreshIntervalMs;
      const rootFetchSeq = this.liveRootSeq;
      const subPromise = shouldRefreshSubs
        ? (this.get(`/v1/sessions?limit=${SUB_SESSIONS_GLOBAL_LIMIT}&q=is:sub`, "background") as Promise<UnifloSession[]>).catch(() => null)
        : Promise.resolve(null);
      // Await root sessions first so urgent binding never blocks on background `is:sub` scans.
      const rawRoots = await (this.get("/v1/sessions?limit=300&q=is:root", "interactive", undefined, urgentBinding) as Promise<UnifloSession[]>);
      const rootsList = Array.isArray(rawRoots) ? rawRoots.filter(s => this.missing.accept(s)) : [];
      const roots = mergeLiveRootsIntoFetchedRoots(rootsList.filter((s) => !s.parent), this.liveRootsByKey, rootFetchSeq, 300);
      const previousRoots = this.sessions;
      let previousCounts = this.childCounts;
      this.sessions = roots;

      const nextKnown = new Map<string, string>();
      for (const s of roots) {
        if (this.lineage.observe(s.key)) this.resetSessionEvents(s.key);
        nextKnown.set(s.key, sessionSig(s));
      }
      this.known = new Map([...this.known, ...nextKnown]);
      if (urgentBinding) this.releaseBindings?.();

      const rawSubs = await subPromise;

      const subsSource =
        rawSubs !== null
          ? (Array.isArray(rawSubs) ? rawSubs.filter((s) => Boolean(s.parent) && this.missing.accept(s)) : [])
          : shouldRefreshSubs && rootsList.some((s) => Boolean(s.parent))
            ? rootsList.filter((s) => Boolean(s.parent))
            : null;

      if (subsSource !== null) {
        this.lastSubRefreshAt = now;
        this.subSessionsTruncated =
          rawSubs !== null
            ? Array.isArray(rawSubs) && rawSubs.length >= SUB_SESSIONS_GLOBAL_LIMIT
            : rootsList.length >= SUB_SESSIONS_GLOBAL_LIMIT;
        this.childCounts = new Map();
        const priorParents = this.parentBySession;
        this.parentBySession = new Map();
        this.childByParent = new Map();
        this.subSessionsByKey = new Map();
        for (const s of subsSource) {
          this.recordChildSession(s, true);
          nextKnown.set(s.key, sessionSig(s));
        }
        // An incomplete global tail cannot disprove a parent by omission.
        if (!this.subSessionsTruncated) {
          for (const key of priorParents.keys()) {
            if (!this.parentBySession.has(key) && this.lineage.observe(key)) this.resetSessionEvents(key);
          }
        }
        this.rebuildChildCounts();
        this.subSessionsLoaded = true;
      } else {
        if (shouldRefreshSubs) {
          this.subSessionsLoaded = false;
          this.subSessionsTruncated = false;
        }
        for (const key of this.parentBySession.keys()) {
          const prevSig = this.known.get(key);
          if (prevSig !== undefined) nextKnown.set(key, prevSig);
        }
      }
      this.known = nextKnown;

      const rootsByKey = this.named.size ? new Map(this.sessions.map((s) => [s.key, s])) : undefined;
      for (const [key, old] of this.named) {
        const current = rootsByKey?.get(old.key);
        if (current && key === current.key) this.named.delete(key);
        else if (current) this.named.set(key, current);
        else {
          const currentSub = this.subSessionsByKey.get(old.key);
          if (currentSub) this.named.set(key, currentSub);
        }
      }

      this.releaseBindings?.();
      // Named sessions outside the recent list go stale too: refresh concurrently at most once per minute.
      let namedChanged = false;
      if (this.named.size > 0 && now - this.lastNamedRefreshAt >= 60_000) {
        // A roots-only refresh shares the live count map. Capture it before
        // allowing SSE updates during this await. Live writes replace tuples.
        if (previousCounts === this.childCounts) previousCounts = new Map(previousCounts);
        this.lastNamedRefreshAt = now;
        const entries = [...this.named.entries()];
        const results = await Promise.allSettled(
          entries.map(async ([key, old]) => {
            // By its full key: the name may have been a short prefix.
            const s = (await this.get(`/v1/sessions/${encodeURIComponent(old.key)}`, "background")) as UnifloSession;
            return { key, old, s };
          }),
        );
        for (const res of results) {
          if (res.status !== "fulfilled") continue;
          const { key, old, s } = res.value;
          if (this.named.get(key) !== old || !this.missing.accept(s)) continue;
          if (s.updated_at !== old.updated_at || s.title !== old.title || s.status !== old.status) namedChanged = true;
          this.named.set(key, s);
        }
      }
      if (namedChanged || this.snapshotChanged(previousRoots, previousCounts)) this.onChange();
    } catch {
      /* uniflo is optional */
    }
  }

  /** Root order matters; subtree counters are keyed independently of response order. */
  private snapshotChanged(roots: UnifloSession[], counts: Map<string, [number, number]>): boolean {
    if (roots.length !== this.sessions.length || counts.size !== this.childCounts.size) return true;
    if (roots.some((s, i) => this.liveSessionSig(s) !== this.liveSessionSig(this.sessions[i]!))) return true;
    if (counts === this.childCounts) return false;
    for (const [key, [total, working]] of counts) {
      const current = this.childCounts.get(key);
      if (!current || current[0] !== total || current[1] !== working) return true;
    }
    return false;
  }

  private async requestText(
    url: string,
    opts: { headers?: Record<string, string>; timeoutMs?: number; signal?: AbortSignal; priority?: "interactive" | "background" } = {},
  ): Promise<{ ok: boolean; status: number; body: string }> {
    if (shouldUseKeepAliveHttp(url)) {
      return httpGetText(url, opts);
    }
    const signal =
      opts.signal ?? (opts.timeoutMs && opts.timeoutMs > 0 ? AbortSignal.timeout(opts.timeoutMs) : undefined);
    const res = await fetch(url, {
      headers: opts.headers,
      signal,
    });
    const body = await res.text();
    return { ok: res.ok, status: res.status, body };
  }

  private async get(path: string, priority: "interactive" | "background" = "interactive", signal?: AbortSignal, bypassBackgroundLane = false, clientTimeoutMs?: number): Promise<any> {
    const sem = priority === "background" ? this.backgroundSem : this.interactiveSem;
    return getUnifloJson(this.base, path, sem, {
      headers: this.token ? { Authorization: `Bearer ${this.token}` } : {}, timeoutMs: this.requestTimeoutMs, priority, signal,
      ...(clientTimeoutMs !== undefined ? { clientTimeoutMs } : {}),
      ...(bypassBackgroundLane ? { bypassBackgroundLane: true } : {}),
      ...(this.jsonWorkerOffloadBytes ? { offloadBytes: this.jsonWorkerOffloadBytes() } : {}),
    });
  }

  private setEventsFailureState(
    sessionKey: string,
    state: { consecutive: number; cooldownUntil: number; lastError: string },
  ): void {
    if (this.eventsFailureState.has(sessionKey)) {
      this.eventsFailureState.delete(sessionKey);
    } else if (this.eventsFailureState.size >= EVENTS_FAILURE_STATE_MAX) {
      const oldest = this.eventsFailureState.keys().next().value;
      if (oldest !== undefined) this.eventsFailureState.delete(oldest);
    }
    this.eventsFailureState.set(sessionKey, state);
  }

  private recordEventsFailure(sessionKey: string, err: unknown): void {
    if (!isTransientUnifloEventsError(err)) return;
    const prev = this.eventsFailureState.get(sessionKey);
    const consecutive = (prev?.consecutive ?? 0) + 1;
    let cooldownUntil = prev?.cooldownUntil ?? 0;
    if (consecutive >= EVENTS_FAILURE_COOLDOWN_THRESHOLD) {
      const shift = Math.min(consecutive - EVENTS_FAILURE_COOLDOWN_THRESHOLD, 4);
      const backoffMs = Math.min(
        EVENTS_FAILURE_COOLDOWN_MAX_MS,
        this.eventsFailureCooldownBaseMs * (1 << shift),
      );
      cooldownUntil = Date.now() + backoffMs;
    }
    this.setEventsFailureState(sessionKey, {
      consecutive,
      cooldownUntil,
      lastError: err instanceof Error ? err.message : String(err),
    });
  }

  /** Exact key lookup first, falling back to short-ID prefix match (never crossing `:` subagent boundaries). */
  private findSessionExactOrShort(key: string): UnifloSession | undefined {
    const candidate = this.lookupExactOrShort(key);
    return candidate && this.missing.permitsResolution(key.trim(), candidate) ? candidate : undefined;
  }

  private lookupExactOrShort(key: string): UnifloSession | undefined {
    const trimmed = key.trim();
    if (!trimmed) return undefined;
    const exactSession = this.sessions.find((x) => x.key === trimmed);
    if (exactSession) return exactSession;
    const directNamed = this.named.get(trimmed);
    if (directNamed && directNamed.key === trimmed) return directNamed;
    for (const v of this.named.values()) {
      if (v.key === trimmed) return v;
    }
    const exactSub = this.subSessionsByKey.get(trimmed);
    if (exactSub) return exactSub;
    const colon = trimmed.indexOf(":");
    const short = colon >= 0 ? trimmed.length - colon - 1 < 32 : trimmed.length < 32;
    if (!short) return directNamed;
    const isShortPrefix = (x: UnifloSession) =>
      x.key.startsWith(trimmed) && x.key.length > trimmed.length && x.key[trimmed.length] !== ":";
    let match: UnifloSession | undefined;
    for (const list of [this.sessions, this.named.values()]) {
      for (const candidate of list) {
        if (!isShortPrefix(candidate)) continue;
        if (match && match.key !== candidate.key) return undefined;
        match = candidate;
      }
    }
    if (match) return match;
    let subMatch: UnifloSession | undefined;
    for (const candidate of this.subSessionsByKey.values()) {
      if (!isShortPrefix(candidate)) continue;
      if (subMatch && subMatch.key !== candidate.key) return undefined;
      subMatch = candidate;
    }
    return subMatch;
  }

  /** Clears negative/throttle lookup backoff for explicit session re-bind retries. */
  clearNamedWait(key?: string): void {
    this.namedWait.clear(key);
  }

  private namedSession(key: string): UnifloSession | undefined {
    if (this.missing.has(key)) return this.findSessionExactOrShort(key);
    // `claude attach <id>` names a short prefix of the id.
    const colon = key.indexOf(":");
    const short = colon >= 0 ? key.length - colon - 1 < 32 : key.length < 32;
    const isPrefixHit = (x: UnifloSession) =>
      x.key === key || (short && x.key.startsWith(key) && x.key.length > key.length && x.key[key.length] !== ":");
    const geminiId = key.startsWith("gemini:") && GEMINI_SESSION_UUID.test(key.slice(colon + 1)) ? key.slice(colon + 1).toLowerCase() : undefined;
    const s = this.findSessionExactOrShort(key);
    if (s) return s;
    if (short && this.sessions.filter(isPrefixHit).length > 1) return undefined;
    if (this.namedWait.shouldWait(key)) return undefined;
    this.namedWait.markAttempt(key);
    const lookup = async (): Promise<UnifloSession | undefined> => {
      try {
        const exact = (await this.get(`/v1/sessions/${encodeURIComponent(key)}`)) as UnifloSession;
        if (exact && isPrefixHit(exact)) return exact;
      } catch (e) {
        if (!short && !geminiId) throw e;
      }
      if (geminiId) {
        const prefix = geminiId.slice(0, 8);
        const q = new URLSearchParams({ q: `is:root h:gemini ${prefix}`, limit: "20" });
        const indexed = await this.get(`/v1/sessions?${q}`).catch(() => []);
        const candidates = new Map([...this.sessions, ...(Array.isArray(indexed) ? indexed as UnifloSession[] : [])]
          .filter((s) => s.key.startsWith("gemini:") && s.key.toLowerCase().endsWith(`-${prefix}`))
          .map((s) => [s.key, s]));
        const matches = (await Promise.all([...candidates.values()].map(async (s) =>
          (await geminiSessionId(s))?.toLowerCase() === geminiId ? s : undefined,
        ))).filter(Boolean);
        return matches.length === 1 ? matches[0] : undefined;
      }
      if (!short) return undefined;
      const q = new URLSearchParams({ q: key.slice(colon + 1), limit: "10" });
      const found = ((await this.get(`/v1/sessions?${q}`)) as UnifloSession[]).filter(isPrefixHit);
      const exact = found.find((x) => x.key === key);
      if (exact) return exact;
      return found.length === 1 ? found[0] : undefined;
    };
    void lookup()
      .then((found) => {
        if (!found || this.missing.has(key) || !this.missing.accept(found)) return;
        this.named.set(key, found);
        this.namedWait.clear(key);
        this.onChange();
      })
      .catch(() => {});
    return undefined;
  }

  private scheduleAsyncTranscriptMetaRefresh(sessionKey: string, rawSource: string, updatedAt: number): void {
    if (this.transcriptMetaInflight.has(sessionKey)) return;
    const resolvedSource = resolveTranscriptPath(rawSource);
    if (!resolvedSource) return;
    this.transcriptMetaInflight.add(sessionKey);

    void (async () => {
      try {
        const now = Date.now();
        const st = await statAsync(resolvedSource).catch(() => null);
        if (!st || !st.isFile()) return;
        const prev = this.transcriptMetaCache.get(sessionKey);
        if (prev && prev.source === rawSource && prev.ino === st.ino && prev.size === st.size && prev.mtimeMs === st.mtimeMs) {
          prev.updatedAt = updatedAt;
          prev.lastAsyncCheckAt = now;
          return;
        }
        let parsed: { model?: string; thinkingLevel?: string; queuedItems?: string[]; hasQueueOp: boolean };
        const fh = await openAsync(resolvedSource, "r");
        try {
          const appended = prev?.source === rawSource && prev.ino === st.ino &&
            prev.lastReadOffset !== undefined && st.size > prev.lastReadOffset;
          if (sessionKey.startsWith("codex:")) {
            const turn = await latestCodexTurn(fh, st.size, appended ? prev.lastReadOffset : 0);
            const current = turn ?? (appended ? prev : undefined);
            parsed = { model: current?.model, thinkingLevel: current?.thinkingLevel, hasQueueOp: false };
          } else if (appended && st.size - prev.lastReadOffset! <= TRANSCRIPT_BLOCK_BYTES && !prev.hasQueueOp) {
            const deltaLen = st.size - prev!.lastReadOffset!;
            const deltaBuf = Buffer.allocUnsafe(deltaLen);
            const { bytesRead } = await fh.read(deltaBuf, 0, deltaLen, prev!.lastReadOffset!);
            const deltaText = deltaBuf.subarray(0, bytesRead).toString("utf8");
            if (deltaText.includes('"queue-operation"')) {
              const fullText = await readCompleteTailTextAsync(fh, st.size, DEFAULT_TRANSCRIPT_TAIL_BYTES);
              parsed = parseJsonlTailText(fullText);
            } else {
              const deltaParsed = parseJsonlTailText(deltaText);
              parsed = {
                model: deltaParsed.model ?? prev!.model,
                thinkingLevel: deltaParsed.thinkingLevel ?? prev!.thinkingLevel,
                hasQueueOp: false,
              };
            }
          } else {
            const fullText = await readCompleteTailTextAsync(fh, st.size, DEFAULT_TRANSCRIPT_TAIL_BYTES);
            parsed = parseJsonlTailText(fullText);
          }
        } finally {
          await fh.close();
        }

        const nextMeta = {
          source: rawSource,
          updatedAt,
          mtimeMs: st.mtimeMs,
          size: st.size,
          ino: st.ino,
          lastReadOffset: st.size,
          lastAsyncCheckAt: now,
          hasQueueOp: parsed.hasQueueOp,
          ...(parsed.model ? { model: parsed.model } : {}),
          ...(parsed.thinkingLevel ? { thinkingLevel: parsed.thinkingLevel } : {}),
          ...(parsed.queuedItems ? { queuedItems: parsed.queuedItems } : {}),
        };
        const changed =
          prev?.model !== nextMeta.model ||
          prev?.thinkingLevel !== nextMeta.thinkingLevel ||
          JSON.stringify(prev?.queuedItems ?? null) !== JSON.stringify(nextMeta.queuedItems ?? null);
        if (this.transcriptMetaCache.has(sessionKey)) {
          this.transcriptMetaCache.delete(sessionKey);
        } else if (this.transcriptMetaCache.size >= MAX_TRANSCRIPT_META_CACHE) {
          const oldestKey = this.transcriptMetaCache.keys().next().value;
          if (oldestKey !== undefined) this.transcriptMetaCache.delete(oldestKey);
        }
        this.transcriptMetaCache.set(sessionKey, nextMeta);
        if (changed) this.onChange();
      } catch {
        /* ignore transient file read races */
      } finally {
        this.transcriptMetaInflight.delete(sessionKey);
      }
    })();
  }

  /**
   * Attaches the matching Uniflo session to each agent.
   * 0. The session the process names itself (`hints`: its registry file or
   *    `--resume <id>`), even when it is too old for the recent list.
   * 1. Same process id (exact).
   * 2. Otherwise same harness + cwd, but only when exactly one live agent and
   *    one candidate session share that pair — never guess between several.
   * 3. Otherwise same harness + cwd + title (the terminal title a harness sets is
   *    its session title), again only when one agent and one session share it.
   *
   * Guesses 2 and 3 only consider sessions from the terminal's own lifetime
   * (`created`: when the terminal was opened): a session that started after
   * it, or was written to after it (a program that continued an older one).
   * Without this a new agent in a folder showed the folder's previous
   * conversation until its own session appeared.
   */
  enrich(
    agents: Agent[],
    pids: Map<string, number | undefined>,
    hints: Map<string, string> = new Map(),
    created: Map<string, number> = new Map(),
    statusMsgs: Map<string, string> = new Map(),
    noNativeStatus?: Set<string>,
    clearedSessions?: Map<string, { at: number; prevSessionKey?: string }>,
    previous?: ReadonlyMap<string, Agent>,
  ): Agent[] {
    if (!this.sessions.length && !hints.size) return agents;
    const isShellOrExited = (a: Agent): boolean =>
      Boolean(a.isShell || (a as Agent & { exitedToShell?: boolean }).exitedToShell);
    const isBlockedByClear = (a: Agent, s: UnifloSession): boolean => {
      const cleared = clearedSessions?.get(a.key);
      if (!cleared) return false;
      // Structural exclusion: once `/clear` records `prevSessionKey`, that cleared session key
      // can never re-bind to this agent regardless of late summary flushes after `cleared.at`.
      if (cleared.prevSessionKey && s.key === cleared.prevSessionKey) {
        return true;
      }
      if (s.updated_at <= cleared.at && (s.started_at ?? 0) < cleared.at - 2000) {
        return true;
      }
      return false;
    };
    const effectiveBorn = (a: Agent): number | undefined => {
      const born = created.get(a.key);
      const cleared = clearedSessions?.get(a.key)?.at;
      if (born && cleared) return Math.max(born, cleared);
      return cleared ?? born;
    };
    const fits = (a: Agent, s: UnifloSession): boolean => {
      if (isBlockedByClear(a, s)) return false;
      const born = effectiveBorn(a);
      if (!born) return true;
      return (s.started_at ?? 0) >= born - BORN_SLACK_MS || s.updated_at > born;
    };
    const startedNearOrAfterBorn = (a: Agent, s: UnifloSession): boolean => {
      if (isBlockedByClear(a, s)) return false;
      const born = effectiveBorn(a);
      if (!born || !s.started_at) return true;
      return s.started_at >= born - 120_000;
    };
    const normStatusMsg = (raw: string | undefined): string =>
      (raw ?? "")
        .replace(/^[A-Za-z0-9_-]{1,24}:\s*/, "")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 48);
    const normText = (raw: string | undefined): string => (raw ?? "").replace(/\s+/g, " ").trim();

    const isBetterPidSession = (cand: UnifloSession, cur: UnifloSession): boolean => {
      const candWork = cand.status === "work";
      const curWork = cur.status === "work";
      if (candWork !== curWork) return candWork;
      return cand.updated_at > cur.updated_at;
    };
    const byPid = new Map<number, UnifloSession>();
    const byHarnessPid = new Map<string, UnifloSession>();
    for (const s of this.sessions) {
      if (!s.pid || s.parent) continue;
      const cur = byPid.get(s.pid);
      if (!cur || isBetterPidSession(s, cur)) byPid.set(s.pid, s);
      const h = harnessId(s.harness);
      if (h) {
        const hk = `${h}\0${s.pid}`;
        const curH = byHarnessPid.get(hk);
        if (!curH || isBetterPidSession(s, curH)) byHarnessPid.set(hk, s);
      }
    }
    const pidSessionFor = (pid: number | undefined, h: string | undefined): UnifloSession | undefined => {
      if (!pid) return undefined;
      if (h) return byHarnessPid.get(`${h}\0${pid}`);
      return byPid.get(pid);
    };
    const used = new Set<string>();
    const matched = new Map<string, UnifloSession>();
    const explicitHintMiss = new Set<string>();
    const ownership = computeSessionEnrichOwnership(agents, pids, hints);

    const wanted = new Set(hints.values());
    for (const k of this.named.keys()) if (!wanted.has(k)) this.named.delete(k);
    for (const a of agents) {
      if (isShellOrExited(a)) continue;
      const key = hints.get(a.key) ?? this.missing.removedHint(a, pids.get(a.key), clearedSessions?.get(a.key)?.at);
      if (!key) continue;
      const s = this.namedSession(key);
      const pid = pids.get(a.key);
      const h = harnessId(a.harness);
      const pidSess = pid && h ? pidSessionFor(pid, h) : undefined;
      const validPid = pidSess && !used.has(pidSess.key) && !isBlockedByClear(a, pidSess) && !isSessionClaimedByOtherAgent(pidSess, a.key, pid, ownership) ? pidSess : undefined;
      // Only a PID hit within this lifetime can override an unresolved hint. An older hit may
      // still be the session being replaced, even though Pass 1b accepts it without a hint.
      const pidFallback = validPid && fits(a, validPid) && clearedSessions?.get(a.key)?.prevSessionKey !== validPid.key
        ? validPid : undefined;
      if (!s || isBlockedByClear(a, s)) {
        const freshPidHit = Boolean(
          pidFallback && h && h !== "antigravity" && (pidFallback.started_at ?? 0) >= (effectiveBorn(a) ?? 0) - BORN_SLACK_MS,
        );
        if (pidFallback && (s ? pidFallback.updated_at > s.updated_at : h === "omp" || h === "pi" || this.missing.has(key) || freshPidHit)) {
          matched.set(a.key, pidFallback);
          used.add(pidFallback.key);
        } else {
          explicitHintMiss.add(a.key);
        }
        continue;
      }
      if (s.parent) {
        // Shared-PID harnesses (e.g. omp workers) can surface a child lock while the same PID owns
        // a live root session (or its parent). Prefer the process's own root session when present
        // and block children of a cleared/shared-PID parent; otherwise allow explicit resume hints
        // (such as `codex resume <subagent-uuid>`) to bind the resumed subagent directly.
        if (pidFallback) {
          matched.set(a.key, pidFallback);
          used.add(pidFallback.key);
          continue;
        }
        const rootOfParent = this.rootSessionKey(s.parent);
        const parentSess = this.findSessionExactOrShort(s.parent);
        const rootParentSess = rootOfParent !== s.parent ? this.findSessionExactOrShort(rootOfParent) : parentSess;
        const parentOwnedBySamePid = Boolean(
          pid &&
            (pidSess?.key === s.parent ||
              pidSess?.key === rootOfParent ||
              (parentSess?.pid === pid && (!h || harnessId(parentSess.harness) === h)) ||
              (rootParentSess?.pid === pid && (!h || harnessId(rootParentSess.harness) === h))),
        );
        if (parentOwnedBySamePid) {
          if (validPid && (validPid.key === s.parent || validPid.key === rootOfParent)) {
            matched.set(a.key, validPid);
            used.add(validPid.key);
          } else {
            explicitHintMiss.add(a.key);
          }
          continue;
        }
        const parentBlockedByClear =
          clearedSessions?.get(a.key)?.prevSessionKey === s.parent ||
          clearedSessions?.get(a.key)?.prevSessionKey === rootOfParent ||
          Boolean(parentSess && isBlockedByClear(a, parentSess)) ||
          Boolean(rootParentSess && isBlockedByClear(a, rootParentSess));
        if (parentBlockedByClear) {
          explicitHintMiss.add(a.key);
          continue;
        }
      }
      if (!used.has(s.key)) {
        const chosen = canPidOverrideExplicitHint(h, s, validPid, a.key, ownership) ? validPid! : s;
        matched.set(a.key, chosen);
        used.add(chosen.key);
      }
    }

    const antigravitySiblingFitsBetter = (a: Agent, s: UnifloSession, born: number, h: string | undefined): boolean => {
      if (h !== "antigravity" || !a.cwd || !s.started_at) return false;
      return agents.some((b) => {
        if (b === a || isShellOrExited(b) || matched.has(b.key) || explicitHintMiss.has(b.key)) return false;
        if (harnessId(b.harness) !== h || b.cwd !== a.cwd) return false;
        const bBorn = created.get(b.key);
        if (!bBorn) return false;
        const bInWindow = s.started_at! >= bBorn - 15_000 && s.started_at! <= bBorn + 180_000;
        const myDiff = Math.abs(s.started_at! - born);
        const bDiff = Math.abs(s.started_at! - bBorn);
        return bInWindow && bDiff + 15_000 < myDiff;
      });
    };

    // Pass 1a: Exact PID match for sessions started near or after terminal creation.
    for (const a of agents) {
      if (isShellOrExited(a) || matched.has(a.key) || explicitHintMiss.has(a.key)) continue;
      const pid = pids.get(a.key);
      const h = harnessId(a.harness);
      const s = pidSessionFor(pid, h);
      if (!s || used.has(s.key) || s.pid !== pid || isBlockedByClear(a, s)) continue;
      const born = effectiveBorn(a);
      if (born && s.started_at) {
        if (!startedNearOrAfterBorn(a, s)) continue;
        if (antigravitySiblingFitsBetter(a, s, born, h)) continue;
      }
      matched.set(a.key, s);
      used.add(s.key);
    }

    // Pass 1b: Exact PID match for interactive resume (session started earlier than terminal,
    // owned by this exact PID and harness), keeping sibling guards.
    for (const a of agents) {
      if (isShellOrExited(a) || matched.has(a.key) || explicitHintMiss.has(a.key)) continue;
      const pid = pids.get(a.key);
      const h = harnessId(a.harness);
      const s = pidSessionFor(pid, h);
      if (!s || used.has(s.key) || s.pid !== pid || isBlockedByClear(a, s)) continue;
      const born = effectiveBorn(a);
      if (!born || !s.started_at || startedNearOrAfterBorn(a, s)) continue;
      const hasSharedPidPeer = agents.some(
        (b) => b !== a && !isShellOrExited(b) && pids.get(b.key) === pid,
      );
      const hasUnmatchedOlderSibling = agents.some(
        (b) =>
          b !== a &&
          !isShellOrExited(b) &&
          !matched.has(b.key) &&
          !explicitHintMiss.has(b.key) &&
          harnessId(b.harness) === h &&
          b.cwd === a.cwd &&
          (created.get(b.key) ?? Infinity) <= s.started_at! + 120_000,
      );
      // Antigravity shares a backend process whose PIDs can be misattributed across tabs, so
      // require `updated_at > born`. Dedicated per-terminal CLI harnesses (`omp`, `codex`,
      // `claude`, …) report authoritative PID ownership even right after `/resume` before a new turn.
      const allowInteractiveResume =
        !hasSharedPidPeer &&
        !hasUnmatchedOlderSibling &&
        (s.updated_at > born || (Boolean(h) && h !== "antigravity" && harnessId(s.harness) === h));
      if (!allowInteractiveResume) continue;
      if (antigravitySiblingFitsBetter(a, s, born, h)) continue;
      matched.set(a.key, s);
      used.add(s.key);
    }

    const weekAgo = Date.now() - 7 * 86400_000;

    // An explicit current binding reserves its key before matching siblings.
    // A previous snapshot alone is weaker than a new exact title/start match.
    const reserve = (a: Agent, prior: Agent | undefined) => {
      if (isShellOrExited(a) || matched.has(a.key) || explicitHintMiss.has(a.key)) return;
      if (!prior?.sessionKey || used.has(prior.sessionKey) || prior.cwd !== a.cwd) return;
      if (prior !== a && (!a.programPid || prior.programPid !== a.programPid || prior.sessionClearedAt)) return;
      const known = this.findSessionExactOrShort(prior.sessionKey);
      if (!known || known.parent || used.has(known.key) || isBlockedByClear(a, known) ||
        (known.pid && known.pid !== pids.get(a.key)) || harnessId(known.harness) !== harnessId(a.harness)) return;
      matched.set(a.key, known);
      used.add(known.key);
    };
    for (const a of agents) if (a.sessionKey) reserve(a, a);

    // Step 1.5a: Disambiguate by the harness's live status. An exact title can identify
    // an interactive resume before a new write; weaker snippets still need a time signal.
    const msgLeft = agents.filter(
      (a) => !isShellOrExited(a) && !matched.has(a.key) && !explicitHintMiss.has(a.key) && a.cwd && harnessId(a.harness),
    );
    for (const a of msgLeft) {
      const h = harnessId(a.harness);
      const rawStatus = statusMsgs.get(a.key);
      const snip = normStatusMsg(rawStatus);
      const fullStatus = normText(rawStatus);
      if (snip.length < 10) continue;
      if (msgLeft.some((b) => b !== a && harnessId(b.harness) === h && b.cwd === a.cwd && normStatusMsg(statusMsgs.get(b.key)) === snip)) {
        continue;
      }
      const cands = this.sessions.filter((s) => {
        if (s.parent || harnessId(s.harness) !== h || s.cwd !== a.cwd || used.has(s.key) || isBlockedByClear(a, s) || isSessionClaimedByOtherAgent(s, a.key, pids.get(a.key), ownership)) return false;
        const t = normText(cleanTitle(s.title));
        if (t === fullStatus) return true;
        if (s.updated_at <= weekAgo || !fits(a, s)) return false;
        const p = normText(s.preview);
        return (t.length >= 6 && (t.includes(snip) || snip.includes(t))) || (p.length >= 10 && p.includes(snip));
      });
      if (cands.length !== 1) continue;
      matched.set(a.key, cands[0]!);
      used.add(cands[0]!.key);
    }

    matchExactSessionStarts(msgLeft, this.sessions, matched, used, effectiveBorn,
      (a, s) => s.updated_at > weekAgo && fits(a, s) && !isSessionClaimedByOtherAgent(s, a.key, pids.get(a.key), ownership));

    if (previous) for (const a of msgLeft) if (!a.sessionKey) reserve(a, previous.get(a.key));

    // Step 1.5b: 1:1 creation-time window pairing for concurrent agents in the same (harness, cwd).
    const timeGroups = new Map<string, Agent[]>();
    for (const a of agents) {
      if (isShellOrExited(a) || matched.has(a.key) || explicitHintMiss.has(a.key) || !a.cwd || !effectiveBorn(a)) continue;
      const h = harnessId(a.harness);
      if (!h) continue;
      const k = `${h}\u0000${a.cwd}`;
      let list = timeGroups.get(k);
      if (!list) {
        list = [];
        timeGroups.set(k, list);
      }
      list.push(a);
    }
    for (const [k, rawGroup] of timeGroups) {
      const [h, cwd] = k.split("\u0000");
      const group = [...rawGroup].sort((x, y) => effectiveBorn(x)! - effectiveBorn(y)!);
      const pool = this.sessions
        .filter((s) => !s.parent && harnessId(s.harness) === h && s.cwd === cwd && !used.has(s.key) && s.updated_at > weekAgo && typeof s.started_at === "number" && s.started_at > 0)
        .sort((x, y) => x.started_at! - y.started_at!);
      if (!pool.length) continue;

      const inWindow = (a: Agent, s: UnifloSession) => {
        if (isBlockedByClear(a, s) || isSessionClaimedByOtherAgent(s, a.key, pids.get(a.key), ownership)) return false;
        return isSessionInAgentBirthWindow(a, s, effectiveBorn(a)!, BORN_SLACK_MS, group, effectiveBorn);
      };

      let remAgents = group.filter((a) => !matched.has(a.key));
      let remSessions = pool.filter((s) => !used.has(s.key) && remAgents.some((a) => inWindow(a, s)));
      let progress = true;
      while (progress && remAgents.length && remSessions.length) {
        progress = false;
        for (const a of [...remAgents]) {
          if (matched.has(a.key)) continue;
          const cands = remSessions.filter((s) => !used.has(s.key) && inWindow(a, s));
          if (cands.length === 1) {
            const s = cands[0]!;
            const rev = remAgents.filter((b) => !matched.has(b.key) && inWindow(b, s));
            if (rev.length === 1) {
              matched.set(a.key, s);
              used.add(s.key);
              progress = true;
            }
          }
        }
        remAgents = remAgents.filter((a) => !matched.has(a.key));
        remSessions = pool.filter((s) => !used.has(s.key) && remAgents.some((a) => inWindow(a, s)));
      }

      if (
        remAgents.length >= 2 &&
        remAgents.length === remSessions.length &&
        strictlyIncreasingStarts(remAgents, effectiveBorn) &&
        strictlyIncreasingStarts(remSessions, s => s.started_at) &&
        remAgents.every((a, idx) => inWindow(a, remSessions[idx]!))
      ) {
        const baseOffset = remSessions[0]!.started_at! - effectiveBorn(remAgents[0]!)!;
        const monotonicConsistent = remAgents.every((a, idx) => {
          const s = remSessions[idx]!;
          const deltaDiff = Math.abs(s.started_at! - effectiveBorn(a)! - baseOffset);
          return deltaDiff <= 30_000;
        });
        if (monotonicConsistent) {
          remAgents.forEach((a, idx) => {
            const s = remSessions[idx]!;
            matched.set(a.key, s);
            used.add(s.key);
          });
        }
      }
    }

    disambiguateSameCwdSessions({ agents, sessions: this.sessions, matched, used, pids, effectiveBorn, isEligible: (a, s) => s.updated_at > weekAgo && !explicitHintMiss.has(a.key) && fits(a, s) && !isSessionClaimedByOtherAgent(s, a.key, pids.get(a.key), ownership) });
    const groups = new Map<string, Agent[]>();
    for (const a of agents) {
      if (isShellOrExited(a) || matched.has(a.key) || explicitHintMiss.has(a.key) || !a.cwd) continue;
      const h = harnessId(a.harness);
      if (!h) continue;
      const k = `${h}\u0000${a.cwd}`;
      let list = groups.get(k);
      if (!list) {
        list = [];
        groups.set(k, list);
      }
      list.push(a);
    }
    for (const [k, group] of groups) {
      if (group.length !== 1) continue;
      const [h, cwd] = k.split("\u0000");
      const target = group[0]!;
      const targetPid = pids.get(target.key);
      const targetBorn = effectiveBorn(target);
      const cands = this.sessions.filter(
        (s) =>
          !s.parent && harnessId(s.harness) === h && s.cwd === cwd && !used.has(s.key) && s.updated_at > weekAgo &&
          fits(target, s) && canUseCwdFallbackForAgent(target, h!, targetPid, s, targetBorn, BORN_SLACK_MS, ownership),
      );
      if (cands.length !== 1) continue;
      matched.set(target.key, cands[0]!);
      used.add(cands[0]!.key);
    }

    const sameTitle = (a?: string, b?: string) => !!a && !!b && a.length >= 6 && b.length >= 6 && (a === b || a.startsWith(b) || b.startsWith(a));
    const left = agents.filter(
      (a) => !isShellOrExited(a) && !matched.has(a.key) && !explicitHintMiss.has(a.key) && a.cwd && a.title && !a.name && harnessId(a.harness),
    );
    for (const a of left) {
      const h = harnessId(a.harness);
      if (left.some((b) => b !== a && harnessId(b.harness) === h && b.cwd === a.cwd && sameTitle(b.title, a.title))) continue;
      const cands = this.sessions.filter(
        (s) =>
          !s.parent && harnessId(s.harness) === h && s.cwd === a.cwd && !used.has(s.key) && s.updated_at > weekAgo &&
          fits(a, s) && sameTitle(cleanTitle(s.title), a.title) && !isSessionClaimedByOtherAgent(s, a.key, pids.get(a.key), ownership),
      );
      if (cands.length !== 1) continue;
      matched.set(a.key, cands[0]!);
      used.add(cands[0]!.key);
    }

    const nowMs = Date.now();
    return agents.map((a) => {
      const s = matched.get(a.key);
      if (!s) return a;
      const kids = this.childCounts.get(s.key);
      const failedKids = kids && kids[0] > 0 ? this.countFailedChildren(s.key) : 0;
      let meta = this.transcriptMetaCache.get(s.key);
      if (meta?.source !== s.source) meta = undefined;
      if (s.source?.trim()) {
        if (this.asyncTranscriptMeta) {
          // H1: pure in-memory read on 100ms publishNow(); trigger throttled async incremental tail refresh off the main loop.
          const isActive = a.status === "working" || a.status === "blocked";
          const needsRefresh =
            !meta ||
            meta.updatedAt !== s.updated_at ||
            (isActive && nowMs - (meta.lastAsyncCheckAt ?? 0) >= 1_200);
          if (needsRefresh) {
            this.scheduleAsyncTranscriptMetaRefresh(s.key, s.source, s.updated_at);
          }
        } else {
          let mtimeMs: number | undefined;
          let size: number | undefined;
          if (a.status === "working" || a.status === "blocked") {
            const resolvedSource = resolveTranscriptPath(s.source);
            if (resolvedSource) {
              try {
                const st = statSync(resolvedSource);
                mtimeMs = st.mtimeMs;
                size = st.size;
              } catch {
                /* ignore stat race */
              }
            }
          }
          const statChanged =
            mtimeMs !== undefined && size !== undefined && meta !== undefined && (meta.mtimeMs !== mtimeMs || meta.size !== size);
          if (!meta || meta.updatedAt !== s.updated_at || statChanged) {
            const read = readJsonlModelAndThinkingTail(s.source, DEFAULT_TRANSCRIPT_TAIL_BYTES, s.key.startsWith("codex:"));
            meta = { source: s.source, updatedAt: s.updated_at, mtimeMs, size, ...read };
            if (this.transcriptMetaCache.has(s.key)) {
              this.transcriptMetaCache.delete(s.key);
            } else if (this.transcriptMetaCache.size >= MAX_TRANSCRIPT_META_CACHE) {
              const oldestKey = this.transcriptMetaCache.keys().next().value;
              if (oldestKey !== undefined) this.transcriptMetaCache.delete(oldestKey);
            }
            this.transcriptMetaCache.set(s.key, meta);
          }
        }
      } else {
        meta = undefined;
      }
      const model = meta?.model ?? s.model;
      const thinkingLevel = meta?.thinkingLevel ?? (model ? extractModelExplicitEffort(model) : undefined);
      const queuedItems = (a.status === "working" || a.status === "blocked") && meta?.queuedItems?.length ? meta.queuedItems : undefined;
      const cacheHitPct = computeSessionCacheHitPct(s.usage);
      // Native herdr/hc status always wins when reported; for harnesses without a native hc status
      // hook (e.g. mcode/minimax, mimo/mimocode, zcode, reasonix), surface Uniflo's live `work` state.
      const status =
        noNativeStatus?.has(a.key) && a.status === "idle" && s.status === "work"
          ? ("working" as const)
          : a.status;
      return {
        ...a,
        status,
        statusSince: a.statusSince ?? s.status_since,
        sessionKey: s.key,
        // A name given in herdr wins over the session title.
        title: a.name ? a.title : (cleanTitle(s.title) ?? a.title),
        model,
        ...(thinkingLevel ? { thinkingLevel } : {}),
        ...(queuedItems ? { queuedItems, queued: queuedItems.length, queuedText: Array.from(queuedItems[0]!).length > 80 ? `${Array.from(queuedItems[0]!).slice(0, 80).join("")}…` : queuedItems[0]! } : {}),
        preview: s.preview ? s.preview.slice(0, 200) : undefined,
        costUsd: typeof s.usage?.cost_usd === "number" ? s.usage.cost_usd : undefined,
        contextTokens: s.usage?.last_context_tokens,
        contextLimit: typeof s.usage?.context_limit === "number" ? s.usage.context_limit : undefined,
        ...(cacheHitPct !== undefined ? { cacheHitPct } : {}),
        subagents: kids?.[0], subagentsWorking: kids?.[1],
        ...(kids?.[0] && ["127.0.0.1", "localhost", "[::1]"].includes(new URL(this.base).hostname) ? (() => { const sw = countAntigravitySwarmWorkersSync(s.key, s.source ? resolveTranscriptPath(s.source) : undefined, this.childByParent); return sw ? { swarmWorkers: sw[0], swarmWorkersWorking: sw[1] } : {}; })() : {}),
        ...(failedKids > 0 ? { subagentsFailed: failedKids, warningNote: `有 ${failedKids} 个子任务失败` } : {}),
        updatedAt: Math.max(a.updatedAt, s.updated_at),
      };
    });
  }

  /** Harness id -> safe icon SVG, or null when Uniflo has none (it doesn't change while it runs). */
  private iconCache = new Map<string, string | null>();

  /** Icons for these harness ids, from Uniflo (`/v1/harnesses/<id>/icon.svg`); unknown ids are left out. */
  async icons(ids: string[]): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    await Promise.all(
      [...new Set(ids)].filter((id) => /^[a-z0-9][a-z0-9_-]{0,31}$/.test(id)).map(async (id) => {
        if (!this.iconCache.has(id)) {
          try {
            const res = await this.requestText(`${this.base}/v1/harnesses/${id}/icon.svg`, {
              headers: this.token ? { Authorization: `Bearer ${this.token}` } : {},
              timeoutMs: UNIFLO_ICON_TIMEOUT_MS,
            });
            // A 404 is final; a failed request is asked again next time.
            if (res.ok) this.iconCache.set(id, safeIconSvg(res.body) ?? null);
            else if (res.status === 404) this.iconCache.set(id, null);
          } catch {
            /* uniflo down: nothing now */
          }
        }
        const svg = this.iconCache.get(id);
        if (svg) out[id] = svg;
      }),
    );
    return out;
  }

  /** Recorded sessions, newest first; subagent sessions only when the filter asks for them (`parent:`). */
  async list(q: string | undefined, limit: number): Promise<SessionInfo[]> {
    const query = new URLSearchParams({ limit: String(Math.min(limit * 4, 200)) });
    if (q?.trim()) query.set("q", q.trim());
    const list = (await this.get(`/v1/sessions?${query}`)) as UnifloSession[];
    const wantKids = /(^|\s)parent:/.test(q ?? "");
    return list
      .filter((s) => (wantKids || !s.parent) && this.missing.accept(s))
      .slice(0, limit)
      .map(toInfo);
  }

  async info(key: string): Promise<SessionInfo> {
    const session = await this.get("/v1/sessions/" + encodeURIComponent(key)) as UnifloSession;
    if (session.key === key) this.missing.accept(session);
    else this.missing.permitsResolution(key, session);
    const error = this.missing.error(key);
    if (error) throw error;
    return toInfo(session);
  }

  /**
   * Returns Uniflo session metadata for `key` (exact or short prefix), checking
   * local caches first and fetching `/v1/sessions/...` (with `/v1/sessions?q=...`
   * fallback) on demand. Returns `null` gracefully when offline or not found.
   */
  async getSessionMeta(key: string): Promise<UnifloSession | null> {
    const trimmed = key.trim();
    if (!trimmed) return null;
    const colon = trimmed.indexOf(":");
    const short = colon >= 0 ? trimmed.length - colon - 1 < 32 : trimmed.length < 32;
    const hit = (x: UnifloSession) =>
      x.key === trimmed || (short && x.key.startsWith(trimmed) && x.key.length > trimmed.length && x.key[trimmed.length] !== ":");

    const cached = this.findSessionExactOrShort(trimmed);
    if (cached) return cached;

    try {
      const exact = (await this.get(`/v1/sessions/${encodeURIComponent(trimmed)}`)) as UnifloSession | undefined;
      if (exact && typeof exact.key === "string") {
        if (!this.missing.accept(exact) || !this.missing.permitsResolution(trimmed, exact)) return null;
        this.named.set(trimmed, exact);
        if (exact.key !== trimmed) this.named.set(exact.key, exact);
        return exact;
      }
    } catch (err) {
      const name = err instanceof Error ? err.name : "";
      const code =
        (err as { code?: string; cause?: { code?: string } } | undefined)?.code ??
        (err as { cause?: { code?: string } } | undefined)?.cause?.code;
      if (name === "TimeoutError" || name === "AbortError" || code === "ECONNREFUSED") {
        return null;
      }
    }

    const query = colon >= 0 ? trimmed.slice(colon + 1).trim() : trimmed;
    if (!query) return null;
    try {
      const q = new URLSearchParams({ q: query, limit: "10" });
      const list = (await this.get(`/v1/sessions?${q}`)) as UnifloSession[] | undefined;
      const matches = Array.isArray(list) ? list.filter(hit) : [];
      const found = matches.find((x) => x.key === trimmed) ?? (matches.length === 1 ? matches[0] : undefined);
      if (found) {
        if (!this.missing.accept(found) || !this.missing.permitsResolution(trimmed, found)) return null;
        this.named.set(trimmed, found);
        if (found.key !== trimmed) this.named.set(found.key, found);
        return found;
      }
    } catch {
      /* uniflo offline or unreachable */
    }
    return null;
  }

  /** Returns the local transcript file path reported by Uniflo for `sessionKey`, if available. */
  async sessionSourcePath(sessionKey: string): Promise<string | undefined> {
    const fromMem = this.sourcePathCache.get(sessionKey);
    if (fromMem) return fromMem;
    const cached =
      this.sessions.find((s) => s.key === sessionKey)?.source ??
      this.named.get(sessionKey)?.source ??
      this.subSessionsByKey.get(sessionKey)?.source;
    if (typeof cached === "string" && cached.trim()) {
      const trimmed = cached.trim();
      this.sourcePathCache.set(sessionKey, trimmed);
      if (this.sourcePathCache.size > 128) {
        const oldest = this.sourcePathCache.keys().next().value;
        if (oldest !== undefined) this.sourcePathCache.delete(oldest);
      }
      return trimmed;
    }
    try {
      const s = (await this.get(`/v1/sessions/${encodeURIComponent(sessionKey)}`)) as UnifloSession;
      if (typeof s?.source === "string" && s.source.trim()) {
        const trimmed = s.source.trim();
        this.sourcePathCache.set(sessionKey, trimmed);
        if (this.sourcePathCache.size > 128) {
          const oldest = this.sourcePathCache.keys().next().value;
          if (oldest !== undefined) this.sourcePathCache.delete(oldest);
        }
        return trimmed;
      }
      return undefined;
    } catch {
      return undefined;
    }
  }

  /** Full-text search over transcripts; optional `filter` (e.g. `since:7d`, `is:live`) keeps queries sub-150ms. */
  async search(q: string, limit: number, filter?: string): Promise<{ total: number; results: SessionHit[] }> {
    const query = new URLSearchParams({ q, limit: String(limit) });
    if (filter?.trim()) query.set("filter", filter.trim());
    const r = (await this.get(`/v1/search?${query}`)) as {
      total?: number;
      results?: Array<{ session: string; harness: string; title?: string; cwd?: string; updated_at: number; hits?: Array<{ event: string; kind: string; ts?: number; snippet?: string }> }>;
    };
    const results = (r.results ?? []).map((x) => ({
      session: x.session,
      harness: x.harness,
      title: cleanTitle(x.title),
      cwd: x.cwd,
      updatedAt: x.updated_at,
      hits: (x.hits ?? []).slice(0, 3).map((h) => ({ event: h.event, kind: h.kind, ts: h.ts, snippet: (h.snippet ?? "").replace(/[\u0002\u0003]/g, "").replace(/\s+/g, " ").trim().slice(0, 240) })),
    }));
    return { total: r.total ?? results.length, results };
  }

  /** Tokens and cost since `since`, biggest spender first (chronological when grouped by day). */
  async usage(
    since: string | undefined,
    groupBy: string,
    maxRows = 15,
  ): Promise<{ since?: number; rows: UsageRow[]; total: UsageRow }> {
    const query = new URLSearchParams({ group_by: groupBy });
    if (since?.trim()) query.set("since", since.trim());
    const r = (await this.get(`/v1/usage?${query}`, "background")) as { since?: number; rows?: Array<Record<string, unknown>>; totals?: Record<string, unknown> };
    const mapped = (r.rows ?? []).map(toUsage);
    const rows = groupBy === "day"
      ? mapped.sort((a, b) => a.key.localeCompare(b.key)).slice(-Math.max(1, maxRows))
      : mapped.sort((a, b) => b.costUsd - a.costUsd || (b.input + b.output + b.cacheRead + b.cacheWrite) - (a.input + a.output + a.cacheRead + a.cacheWrite)).slice(0, Math.max(1, maxRows));
    return { since: r.since ?? undefined, rows, total: toUsage(r.totals ?? {}) };
  }

  /** Recent distinct model IDs used in the last 30 days, ordered by steps/usage (60s SWR cache + inflight dedup). */
  async recentModels(harness?: string): Promise<string[]> {
    const cacheKey = harness?.trim() || "*";
    const cached = this.recentModelsCache.get(cacheKey);
    if (cached && Date.now() - cached.at < RECENT_MODELS_SWR_TTL_MS) return cached.models;

    let p = this.recentModelsInflight.get(cacheKey);
    if (!p) {
      p = (async () => {
        const query = new URLSearchParams({ group_by: "model", since: "30d" });
        if (harness?.trim()) query.set("q", `h:${harness.trim()}`);
        const r = (await this.get(`/v1/usage?${query}`)) as { rows?: Array<Record<string, unknown>> };
        const rows = Array.isArray(r.rows) ? r.rows : [];
        const sorted = [...rows].sort((a, b) => {
          const sa = typeof a.steps === "number" ? a.steps : 0;
          const sb = typeof b.steps === "number" ? b.steps : 0;
          return sb - sa;
        });
        const out: string[] = [];
        const seen = new Set<string>();
        for (const row of sorted) {
          const id = String(row.key || row.label || "").trim();
          if (!id || id === "(other)" || seen.has(id.toLowerCase())) continue;
          seen.add(id.toLowerCase());
          out.push(id);
        }
        this.recentModelsCache.set(cacheKey, { at: Date.now(), models: out });
        return out;
      })().finally(() => {
        if (this.recentModelsInflight.get(cacheKey) === p) {
          this.recentModelsInflight.delete(cacheKey);
        }
      });
      this.recentModelsInflight.set(cacheKey, p);
    }

    if (cached) {
      // Stale-while-revalidate: serve warm list immediately while refreshing in the background.
      void p.catch(() => {});
      return cached.models;
    }
    return p;
  }

  /** Synchronous in-memory usage summary for `sessionKey` from already-polled Uniflo sessions. */
  cachedSessionSummary(sessionKey: string): {
    steps: number;
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    reasoning: number;
    costUsd: number;
    unpricedSteps: number;
    contextTokens?: number;
    contextLimit?: number;
    model?: string;
  } | null {
    const trimmed = sessionKey.trim();
    if (!trimmed) return null;
    const s = this.findSessionExactOrShort(trimmed);
    const u = s?.usage;
    if (!s || !u) return null;
    const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0);
    const optNum = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : undefined);
    const steps = num(u.steps);
    const costUsd = num(u.cost_usd);
    const unpricedSteps =
      typeof u.unpriced_steps === "number" && Number.isFinite(u.unpriced_steps)
        ? u.unpriced_steps
        : u.cost_usd === null && steps > 0
          ? steps
          : 0;
    return {
      steps,
      input: num(u.input),
      output: num(u.output),
      cacheRead: num(u.cache_read),
      cacheWrite: num(u.cache_write),
      reasoning: num(u.reasoning),
      costUsd,
      unpricedSteps,
      ...(optNum(u.last_context_tokens) !== undefined ? { contextTokens: optNum(u.last_context_tokens) } : {}),
      ...(optNum(u.context_limit) !== undefined ? { contextLimit: optNum(u.context_limit) } : {}),
      ...(s.model ? { model: s.model } : {}),
    };
  }

  /** Detailed token, cache, reasoning, context, daily rollup, subagent rollup, and per-model breakdown for one Uniflo session key. */
  async sessionUsage(sessionKey: string, opts?: { skipModels?: boolean; includeSubagents?: boolean }): Promise<NonNullable<AgentUsageReport["session"]> & Pick<AgentUsageReport, "model" | "models">> {
    const mode = opts?.skipModels && opts?.includeSubagents === false ? "lite" : "full";
    const rawUpd = this.named.get(sessionKey)?.updated_at ?? this.sessions.find((s) => s.key === sessionKey)?.updated_at; const rev = this.sessionRevision(sessionKey); const metaUpdatedAt = rawUpd !== undefined ? (rawUpd % 1e11) * 4096 + (rev & 4095) : (this.live ? rev : undefined);
    return this.sessionUsageCache.getOrFetch(sessionKey, mode, metaUpdatedAt, () => this.fetchSessionUsageUncached(sessionKey, opts));
  }
  private async fetchSessionUsageUncached(sessionKey: string, opts?: { skipModels?: boolean; includeSubagents?: boolean }): Promise<NonNullable<AgentUsageReport["session"]> & Pick<AgentUsageReport, "model" | "models">> {
    const n = (obj: Record<string, unknown> | undefined, k: string) =>
      typeof obj?.[k] === "number" && Number.isFinite(obj[k] as number) ? (obj[k] as number) : 0;
    const optN = (obj: Record<string, unknown> | undefined, k: string) =>
      typeof obj?.[k] === "number" && Number.isFinite(obj[k] as number) ? (obj[k] as number) : undefined;
    const stepTsMs = (step: Record<string, unknown>): number | undefined => {
      const raw = step.ts ?? step.timestamp ?? step.at ?? step.created_at;
      if (typeof raw === "number" && Number.isFinite(raw)) return raw > 1e12 ? raw : raw * 1000;
      if (typeof raw === "string") {
        const parsed = Date.parse(raw);
        if (Number.isFinite(parsed)) return parsed;
      }
      return undefined;
    };
    const startOfToday = (() => {
      const d = new Date();
      d.setHours(0, 0, 0, 0);
      return d.getTime();
    })();
    const summarizeTodaySteps = (stepList: Array<Record<string, unknown>>) => {
      let costUsd = 0;
      let unpricedSteps = 0;
      let count = 0;
      const tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
      for (const st of stepList) {
        const ts = stepTsMs(st);
        if (ts === undefined || ts < startOfToday) continue;
        count += 1;
        const c = optN(st, "cost_usd");
        if (c !== undefined) costUsd += c;
        else unpricedSteps += 1;
        tokens.input += n(st, "input");
        tokens.output += n(st, "output");
        tokens.cacheRead += n(st, "cache_read");
        tokens.cacheWrite += n(st, "cache_write");
      }
      return { costUsd, unpricedSteps, count, tokens };
    };

    const [detail, byModel] = await Promise.all([
      this.get(`/v1/sessions/${encodeURIComponent(sessionKey)}/usage`, "background") as Promise<{ totals?: Record<string, unknown>; turns?: Array<Record<string, unknown>>; steps?: Array<Record<string, unknown>> }>,
      opts?.skipModels
        ? Promise.resolve({ rows: [] as Array<Record<string, unknown>> })
        : (this.get(`/v1/usage?q=${encodeURIComponent(sessionKey)}&group_by=model`, "background").catch(() => ({ rows: [] })) as Promise<{ rows?: Array<Record<string, unknown>> }>),
    ]);

    const totals = detail.totals ?? {};
    const turns = Array.isArray(detail.turns) ? detail.turns : [];
    const steps = Array.isArray(detail.steps) ? detail.steps : [];
    const lastStep = steps.length > 0 ? steps[steps.length - 1] : undefined;
    // Uniflo groups each turn by ID. Session totals and child steps never belong in this rate.
    const lastTurn = turns.at(-1);
    const startedAt = optN(lastTurn, "started_at");
    const endedAt = optN(lastStep, "ts");
    const outputTokens = n(lastTurn, "output");
    const turnOutputRate = lastTurn && lastStep && lastTurn.turn === lastStep.turn &&
      n(lastTurn, "turn") > 0 && n(lastTurn, "prompts") > 0 && outputTokens > 0 &&
      startedAt !== undefined && startedAt > 0 && endedAt !== undefined && endedAt > startedAt
      ? { startedAt, elapsedMs: endedAt - startedAt, outputTokens }
      : undefined;
    const prompts = turns.reduce((acc, t) => acc + n(t, "prompts"), 0);
    const contextTokens = optN(totals, "last_context_tokens") ?? optN(lastStep, "context_tokens");
    const contextLimit = optN(totals, "context_limit") ?? optN(lastStep, "context_limit");
    const contextPct =
      optN(lastStep, "context_pct") ??
      (contextTokens !== undefined && contextLimit && contextLimit > 0 ? (contextTokens / contextLimit) * 100 : undefined);
    const models: AgentUsageModelRow[] = (byModel.rows ?? [])
      .map((r) => ({
        model: String(r.label ?? r.key ?? "unknown"),
        steps: n(r, "steps"),
        input: n(r, "input"),
        output: n(r, "output"),
        cacheRead: n(r, "cache_read"),
        cacheWrite: n(r, "cache_write"),
        costUsd: n(r, "cost_usd"),
        unpricedSteps: n(r, "unpriced_steps"),
      }))
      .sort((a, b) => b.costUsd - a.costUsd || b.steps - a.steps);

    const todayMain = summarizeTodaySteps(steps);
    let subagentCount = 0;
    let subagentSteps = 0;
    let subagentCostUsd = 0;
    let subagentUnpricedSteps = 0;
    const subagentTokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    let todaySubagentCostUsd = 0;
    let todaySubagentSteps = 0;
    const todaySubagentTokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

    if (opts?.includeSubagents !== false) {
      const descendants =
        this.live && this.subSessionsLoaded && !this.subSessionsTruncated && this.lastSubRefreshAt > 0
          ? collectLiveDescendantsFromIndex(sessionKey, this.childByParent, this.subSessionsByKey, 3, 80)
          : await fetchDescendantsBfs<UnifloSession>(
              sessionKey,
              (pk) => this.get(`/v1/sessions?${new URLSearchParams({ q: `parent:${pk}`, limit: "100" })}`, "background").catch(() => []) as Promise<UnifloSession[]>,
              (k) => (this.childCounts.get(k)?.[0] ?? 0) > 0,
            );

      subagentCount = descendants.length;
      const crossDayChildren: UnifloSession[] = [];
      for (const child of descendants) {
        const u = child.usage as Record<string, unknown> | undefined;
        const cSteps = n(u, "steps");
        const cCost = n(u, "cost_usd");
        const cUnpriced =
          typeof u?.unpriced_steps === "number" && Number.isFinite(u.unpriced_steps)
            ? u.unpriced_steps
            : u?.cost_usd === null && cSteps > 0
              ? cSteps
              : 0;
        const cIn = n(u, "input");
        const cOut = n(u, "output");
        const cCacheR = n(u, "cache_read");
        const cCacheW = n(u, "cache_write");
        subagentSteps += cSteps;
        subagentCostUsd += cCost;
        subagentUnpricedSteps += cUnpriced;
        subagentTokens.input += cIn;
        subagentTokens.output += cOut;
        subagentTokens.cacheRead += cCacheR;
        subagentTokens.cacheWrite += cCacheW;

        const startedMs = typeof child.started_at === "number" ? (child.started_at > 1e12 ? child.started_at : child.started_at * 1000) : undefined;
        const updatedMs = typeof child.updated_at === "number" ? (child.updated_at > 1e12 ? child.updated_at : child.updated_at * 1000) : undefined;
        if (startedMs !== undefined && startedMs >= startOfToday) {
          todaySubagentCostUsd += cCost;
          todaySubagentSteps += cSteps;
          todaySubagentTokens.input += cIn;
          todaySubagentTokens.output += cOut;
          todaySubagentTokens.cacheRead += cCacheR;
          todaySubagentTokens.cacheWrite += cCacheW;
        } else if (updatedMs !== undefined && updatedMs >= startOfToday) {
          crossDayChildren.push(child);
        }
      }
      if (crossDayChildren.length > 0) {
        const sliced = crossDayChildren.slice(0, 12);
        const childDetails = await Promise.all(
          sliced.map((c) =>
            (this.get(`/v1/sessions/${encodeURIComponent(c.key)}/usage`, "background").catch(() => null) as Promise<{
              steps?: Array<Record<string, unknown>>;
            } | null>),
          ),
        );
        for (const cd of childDetails) {
          if (!cd?.steps?.length) continue;
          const t = summarizeTodaySteps(cd.steps);
          todaySubagentCostUsd += t.costUsd;
          todaySubagentSteps += t.count;
          todaySubagentTokens.input += t.tokens.input;
          todaySubagentTokens.output += t.tokens.output;
          todaySubagentTokens.cacheRead += t.tokens.cacheRead;
          todaySubagentTokens.cacheWrite += t.tokens.cacheWrite;
        }
      }
    }

    return {
      turns: turns.length,
      steps: n(totals, "steps") || steps.length,
      prompts,
      input: n(totals, "input"),
      output: n(totals, "output"),
      cacheRead: n(totals, "cache_read"),
      cacheWrite: n(totals, "cache_write"),
      reasoning: n(totals, "reasoning"),
      costUsd: n(totals, "cost_usd"),
      unpricedSteps: n(totals, "unpriced_steps"),
      contextTokens,
      contextLimit,
      contextPct,
      ...(turnOutputRate ? { turnOutputRate } : {}),
      todayCostUsd: todayMain.costUsd,
      todayUnpricedSteps: todayMain.unpricedSteps,
      todaySteps: todayMain.count,
      todayTokens: todayMain.tokens,
      ...(subagentCount > 0
        ? {
            subagentCount,
            subagentSteps,
            subagentCostUsd,
            subagentUnpricedSteps,
            subagentTokens,
            todaySubagentCostUsd,
            todaySubagentSteps,
            todaySubagentTokens,
          }
        : {}),
      model: typeof lastStep?.model === "string" ? lastStep.model : models[0]?.model,
      models,
    };
  }

  /** The command that opens a session again, as Uniflo knows it for that program. */
  async resume(key: string): Promise<{ supported: boolean; argv?: unknown; cwd?: string }> {
    const result = (await this.get(`/v1/sessions/${encodeURIComponent(key)}/resume`)) as { supported: boolean; argv?: unknown; cwd?: string };
    if (result.supported || !GEMINI_FILE_KEY.test(key)) return result;
    const session = await this.getSessionMeta(key);
    const id = session && await geminiSessionId(session);
    return id ? { supported: true, argv: ["gemini", "--resume", id], cwd: session?.cwd ?? result.cwd } : result;
  }

  /** True when `sessionKey` is currently registered with an active native Uniflo `watchdog` peer channel. */
  async hasWatchdogPeer(sessionKey: string): Promise<boolean> {
    const clean = sessionKey.trim();
    if (!clean) return false;
    try {
      const r = (await this.get("/v1/messages/peers")) as { peers?: Array<{ key?: string; channel?: string }> } | null;
      const peers = Array.isArray(r?.peers) ? r.peers : [];
      return peers.some((p) => p?.key === clean && p?.channel === "watchdog");
    } catch {
      return false;
    }
  }

  /** Attempts direct peer delivery through Uniflo's message bus (`--wake`), returning false on failure. */
  async sendPeerMessage(to: string, text: string, from?: string): Promise<boolean> {
    const cleanTo = to.trim();
    const cleanText = text.trim();
    if (!cleanTo || !cleanText || cleanTo.startsWith("-")) return false;
    const args = ["message", "send", "--wake", "--json", "--url", this.base];
    if (this.token) args.push("--token", this.token);
    if (from?.trim() && !from.trim().startsWith("-")) args.push("--from", from.trim());
    args.push(cleanTo, cleanText);
    try {
      await run("uniflo", args, { timeoutMs: 8_000 });
      return true;
    } catch {
      return false;
    }
  }

  childrenRevision(parentKey: string): string {
    return computeChildrenRevision(parentKey, {
      live: this.live, subSessionsLoaded: this.subSessionsLoaded, subSessionsTruncated: this.subSessionsTruncated,
      lastSubRefreshAt: this.lastSubRefreshAt, childByParent: this.childByParent, subSessionsByKey: this.subSessionsByKey,
      childrenToolEpoch: this.childrenToolEpoch.get(parentKey) ?? 0, fallbackRevision: this.sessionRevision(parentKey),
    });
  }

  private toSubSession(s: UnifloSession, parentKey: string): SubSession {
    return {
      key: s.key,
      parent: s.parent ?? parentKey,
      parentCall: s.parent_call,
      ...(s.role || s.agent_role ? { role: cleanTitle(s.role || s.agent_role) } : {}),
      harness: s.harness,
      title: cleanTitle(s.title),
      preview: s.preview ? s.preview.replace(/<\/?[\w-]+[^>]*>/g, " ").replace(/\s+/g, " ").trim().slice(0, 300) || undefined : undefined,
      model: s.model,
      status: subagentState(s.status),
      statusSince: s.status_since,
      startedAt: s.started_at,
      updatedAt: s.updated_at,
      costUsd: typeof s.usage?.cost_usd === "number" ? s.usage.cost_usd : undefined,
      ...(typeof s.usage?.steps === "number" && s.usage.steps > 0 ? { steps: s.usage.steps } : {}),
      children: this.childCounts.get(s.key)?.[0] ?? 0,
    };
  }

  /** A cached listing can outlive the edge that authorized its worker. A
   * partial local index may not prove membership, but it can disprove it. */
  allowsListedChild(parent: string, child: { key: string; parent?: string }): boolean {
    const known = this.parentBySession.get(child.key);
    return child.key !== parent && !this.missing.has(parent) && !this.missing.has(child.key) && (!child.parent || child.parent === parent) &&
      (known ? known === parent : !this.sessions.some(s => s.key === child.key && !s.parent));
  }

  async classifySubSession(parentKey: string, subKey: string) { if (!parentKey.startsWith("antigravity:") || !subKey.startsWith("antigravity:") || !["127.0.0.1", "localhost", "[::1]"].includes(new URL(this.base).hostname)) return null; return this.workerIdentities.classifyChild(parentKey, subKey, async () => { const s = await this.sessionSourcePath(parentKey).catch(() => undefined); return s ? resolveTranscriptPath(s) : undefined; }); }
  async children(parentKey: string): Promise<SubSession[]> {
    if (this.missing.has(parentKey)) return [];
    const convert = (rows: UnifloSession[]) => this.workerIdentities.enrich(parentKey,
      rows.filter(s => this.allowsListedChild(parentKey, s)).slice(0, CHILDREN_RESULT_LIMIT).map(s => this.toSubSession(s, parentKey)),
      path => this.get(path, "background"), async () => {
        if (!["127.0.0.1", "localhost", "[::1]"].includes(new URL(this.base).hostname)) return;
        const source = await this.sessionSourcePath(parentKey);
        return source ? resolveTranscriptPath(source) : undefined;
      });
    if (this.live && this.subSessionsLoaded && !this.subSessionsTruncated && this.lastSubRefreshAt > 0) {
      const direct = this.childByParent.get(parentKey);
      if (!direct || direct.size === 0) return [];
      const rows: UnifloSession[] = [];
      for (const childKey of direct.keys()) { const sub = this.subSessionsByKey.get(childKey); if (sub) rows.push(sub); }
      rows.sort((a, b) => b.updated_at - a.updated_at);
      return this.childrenCache.getOrLoad(parentKey, ChildrenRosterCache.rosterSignature(rows), CHILDREN_ROSTER_CACHE_TTL_LIVE_MS, () => convert(rows));
    }
    const shouldCache = (sessions: SubSession[]) => !parentKey.startsWith("antigravity:") || sessions.every((s) => Boolean(s.role || (s.kind === "subagent" && s.parentCall) || (s.kind === "swarm_worker" && s.swarmRosterName)));
    return this.childrenCache.getOrLoad(parentKey, ChildrenRosterCache.rosterSignature(null), CHILDREN_ROSTER_CACHE_TTL_FALLBACK_MS, async () => {
      const q = new URLSearchParams({ q: `parent:${parentKey}`, limit: String(CHILDREN_RESULT_LIMIT) });
      return convert((await this.get(`/v1/sessions?${q}`, "interactive")) as UnifloSession[]);
    }, shouldCache);
  }

  /** True when `key` is `root` or a descendant of it (walks up at most 8 parents). */
  async descends(key: string, root: string, grant?: (proof: LineageGrant) => void): Promise<boolean> {
    const id = JSON.stringify([key, root]);
    let read = this.ancestry.get(id);
    if (!read) {
      read = this.lineage.verify(key, root, id => this.missing.has(id), id => this.parentBySession.get(id),
        id => this.get("/v1/sessions/" + encodeURIComponent(id))).finally(() => {
        if (this.ancestry.get(id) === read) this.ancestry.delete(id);
      });
      this.ancestry.set(id, read);
    }
    const proof = await read;
    if (!proof?.()) return false;
    grant?.(proof);
    return true;
  }

  /**
   * Identity of the history preceding this cached head. Only an unchanged local
   * rollout can carry it across head refreshes. Other sources share it for the
   * lifetime of this exact page. Stream invalidation drops the whole entry.
   */
  async historyToken(key: string, limit: number, events: ConvEvent[]): Promise<symbol | undefined> {
    const cacheKey = `${key}\0${limit}`;
    const entry = this.eventsCache.get(cacheKey);
    if (!entry || entry.result.events !== events) return;
    let revision: string | undefined;
    if (key.startsWith("codex:") && ["127.0.0.1", "localhost", "[::1]"].includes(new URL(this.base).hostname)) {
      // Use known metadata only. Never add a session-detail RPC to the read path.
      const source = this.sessions.find(s => s.key === key)?.source ?? this.named.get(key)?.source;
      const path = source && resolveTranscriptPath(source);
      if (path && isAbsolute(path) && path.endsWith(".jsonl")) {
        const st = await lstat(path, { bigint: true }).catch(() => undefined);
        if (this.eventsCache.get(cacheKey) !== entry) return;
        if (st?.isFile()) revision = `${path}\0${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
      }
    }
    if (!entry.history || entry.history.revision !== revision) entry.history = { token: Symbol(), revision };
    return entry.history.token;
  }

  async events(
    sessionKey: string,
    limit = 80,
    before?: string,
    opts?: { bypassCache?: boolean; priority?: "interactive" | "background"; clientTimeoutMs?: number },
  ): Promise<{ events: ConvEvent[]; more: boolean; nextBefore: string | null }> {
    const missing = this.missing.error(sessionKey);
    if (missing) throw missing;
    const requested = Math.min(Math.max(limit, 1), 300);
    let clampedLimit = requested;
    const cacheable = !before;
    const bypassCache = Boolean(opts?.bypassCache);
    const priority = opts?.priority ?? "interactive";
    let cacheKey = `${sessionKey}\0${clampedLimit}${before ? "\0" + before : ""}`;
    const useHistoryCache = !cacheable && priority === "interactive";
    if (!cacheable && before) {
      if (useHistoryCache && !bypassCache) {
        const cachedHistory = this.historyCoalescer.getCached(sessionKey, before, requested);
        if (cachedHistory) return cachedHistory;
      }
      const inflightHistory = this.historyCoalescer.getInflight(sessionKey, before, requested);
      if (inflightHistory) return inflightHistory;
    }
    const cacheTtlMs = this.live ? UNIFLO_EVENTS_CACHE_TTL_LIVE_MS : UNIFLO_EVENTS_CACHE_TTL_POLL_MS;
    const tryStaleFallback = (err: unknown) => {
      if (!cacheable || !isTransientUnifloEventsError(err)) return null;
      const now = Date.now();
      const stale = this.eventsResilience.findStaleFallback(sessionKey, clampedLimit, this.eventsCache, now, this.staleIfErrorMaxAgeMs);
      if (!stale) return null;
      if (priority !== "background") {
        const cdUntil = this.eventsFailureState.get(sessionKey)?.cooldownUntil ?? 0;
        const bgDelayMs = Math.max(this.staleBackgroundRefreshDelayMs, cdUntil > now ? cdUntil - now + UNIFLO_STALE_BG_COOLDOWN_BUFFER_MS : 0);
        this.eventsResilience.scheduleBackgroundRefresh(sessionKey, bgDelayMs, async () => {
          await this.events(sessionKey, clampedLimit, undefined, { bypassCache: true, priority: "background" }).catch(() => undefined);
        });
      }
      return stale;
    };
    if (cacheable && !bypassCache) {
      const now = Date.now();
      const cached = this.eventsCache.get(cacheKey);
      if (cached && now - cached.at < cacheTtlMs) return cached.result;
      const prefix = `${sessionKey}\0`;
      for (const [k, entry] of this.eventsCache) {
        if (!k.startsWith(prefix) || now - entry.at >= cacheTtlMs) continue;
        if (entry.limit < clampedLimit && entry.result.more) continue;
        return sliceCachedEventsPage(entry.result, clampedLimit);
      }
    }
    if (cacheable) {
      const sessionFlight = this.eventsFlights.getJoinable(sessionKey, priority);
      if (sessionFlight) {
        if (!sessionFlight.dispatched) sessionFlight.limit = Math.max(sessionFlight.limit, clampedLimit);
        if (sessionFlight.limit >= clampedLimit) {
          return sessionFlight.promise.then((res) => sliceCachedEventsPage(res, clampedLimit));
        }
        const firstRes = await sessionFlight.promise;
        if (sessionFlight.servedStale) {
          return this.eventsResilience.findStaleFallback(sessionKey, clampedLimit, this.eventsCache, Date.now(), this.staleIfErrorMaxAgeMs) ?? firstRes;
        }
        if (!firstRes.more) return firstRes;
        return this.events(sessionKey, clampedLimit, before, opts);
      }
    }

    // A bad deep cursor must not slow down the live tail or a different cursor.
    const failureKey = before ? sessionKey + "\0" + before : sessionKey;
    const failState = this.eventsFailureState.get(failureKey);
    if (failState && failState.cooldownUntil > Date.now()) {
      const cdErr = new Error(`uniflo events cooldown (${failState.consecutive} failures): ${failState.lastError}`);
      const stale = tryStaleFallback(cdErr);
      if (stale) return stale;
      throw cdErr;
    }

    const startEpoch = this.nextEventsEpoch;
    let historyRead: Promise<EventsPageResult> | undefined;
    const currentHead = () => startEpoch >= this.sessionRevision(sessionKey);
    const current = () => cacheable ? currentHead() : Boolean(before && this.historyCoalescer.isCurrentInflight(sessionKey, before, historyRead));
    const fetchPage = async (): Promise<{ events: ConvEvent[]; more: boolean; nextBefore: string | null }> => {
      const q = new URLSearchParams({ limit: String(clampedLimit), max_text: String(PAGE_TEXT_MAX) });
      if (before) q.set("before", before);
      const ticket = this.missing.watch(sessionKey, this.indexedSession(sessionKey));
      let r: { events?: unknown; next_before?: unknown };
      try {
        r = await this.get(`/v1/sessions/${encodeURIComponent(sessionKey)}/events?${q}`, priority, undefined, false, opts?.clientTimeoutMs);
      } catch (err) {
        const status = terminalMissingStatus(err);
        if (status) {
          if (!current() || !currentHead() || !ticket.valid(this.indexedSession(sessionKey))) throw new SupersededSessionRead();
          this.discardMissingSession(sessionKey, undefined, undefined, status);
          const gone = this.missing.error(sessionKey);
          if (priority === "background") this.onMissingBackgroundSession?.(sessionKey);
          throw gone ?? err;
        }
        if (!current()) throw err;
        if (priority === "interactive") this.recordEventsFailure(failureKey, err);
        const stale = tryStaleFallback(err);
        if (stale) {
          const activeFlight = this.eventsFlights.getActive(sessionKey, priority);
          if (activeFlight) activeFlight.servedStale = true;
          return stale;
        }
        throw err;
      } finally { ticket.done(); }
      let events = (r.events ?? []) as Array<ConvEvent & Record<string, unknown>>;
      // Reject foreign rows before command coalescing, transcript hydration,
      // watermark updates and cache insertion, not just at the stream boundary.
      if (events.some(e => e.session && !this.belongsToSession(sessionKey, e.session))) {
        events = events.filter(e => this.belongsToSession(sessionKey, e.session));
        if (!events.length) throw new SupersededSessionRead();
      }
      if (current()) {
        ticket.success();
        this.eventsFailureState.delete(failureKey);
        this.missing.restore(sessionKey);
      }
      if (
        sessionKey.startsWith("antigravity:") &&
        events.some((e) => typeof e.text === "string" && ANTIGRAVITY_TRUNCATED_RE.test(e.text))
      ) {
        const sourcePath = await this.sessionSourcePath(sessionKey);
        events = await hydrateAntigravityEventsAsync(sessionKey, events, sourcePath);
      }
      const result = {
        events: coalesceLocalCommandEvents(events.map(toConvEvent).filter((e): e is ConvEvent => e !== null)),
        more: r.next_before !== null && r.next_before !== undefined,
        nextBefore: r.next_before === null || r.next_before === undefined ? null : String(r.next_before),
      };
      if (!cacheable && before) {
        if (current() && useHistoryCache && result.events.length > 0 && result.nextBefore !== before) {
          this.historyCoalescer.putCached(sessionKey, before, clampedLimit, result);
        }
        return result;
      }
      const invalidatedAt = this.eventsEpoch.get(sessionKey) ?? this.evictedEventsEpochFloor;
      if (cacheable && startEpoch >= Math.max(this.globalEventsEpoch, invalidatedAt)) {
        if (result.events.length > 0) {
          let tailEvent: ConvEvent | undefined;
          let tailPos: number | null = null;
          for (let i = 0; i < result.events.length; i += 1) {
            const ev = result.events[i]!;
            if (ev.partial === true) continue;
            if (ev.id) this.rememberSeenWatermarkId(sessionKey, ev.id);
            tailEvent = ev;
            const p = parseConvPos(ev.pos);
            if (p !== null) tailPos = p;
          }
          if (tailEvent) {
            this.recordSessionWatermark(
              sessionKey,
              { id: tailEvent.id, pos: tailPos ?? tailEvent.pos, ts: tailEvent.ts, kind: tailEvent.kind, partial: tailEvent.partial },
              { allowRegression: true },
            );
          }
        } else if (!result.more) {
          this.clearSessionWatermark(sessionKey);
        }
        const previous = this.eventsCache.get(cacheKey);
        const history = previous?.history?.revision && previous.result.nextBefore === result.nextBefore &&
          previous.result.events.length === result.events.length && result.events.every((ev, i) => {
            const old = previous.result.events[i]!;
            return ev.id === old.id && ev.pos === old.pos && ev.ts === old.ts && ev.kind === old.kind;
          }) ? previous.history : undefined;
        const cachedAt = Date.now();
        this.eventsCache.delete(cacheKey);
        this.eventsCache.set(cacheKey, { at: cachedAt, limit: clampedLimit, result, history });
        this.eventsResilience.recordSuccess(sessionKey, clampedLimit, result, cachedAt);
        while (this.eventsCache.size > UNIFLO_EVENTS_CACHE_MAX_ENTRIES) {
          const oldest = this.eventsCache.keys().next().value;
          if (oldest === undefined) break;
          this.eventsCache.delete(oldest);
        }
      }
      return result;
    };

    if (!cacheable && before) {
      const p = fetchPage().finally(() => {
        this.historyCoalescer.clearInflight(sessionKey, before, p);
      });
      historyRead = p;
      this.historyCoalescer.setInflight(sessionKey, before, clampedLimit, p);
      return p;
    }

    // One microtask joins a 40-event stream tail and a concurrent wider viewer
    // request. Keep the original epoch even if a live edit arrives in between.
    const p = Promise.resolve().then(() => {
      flight.dispatched = true;
      clampedLimit = flight.limit;
      cacheKey = `${sessionKey}\0${clampedLimit}`;
      return fetchPage();
    }).finally(() => {
      this.eventsFlights.deleteIf(sessionKey, priority, flight);
    });
    const flight = { limit: clampedLimit, servedStale: false, dispatched: false, promise: p };
    this.eventsFlights.set(sessionKey, priority, flight);
    return p.then(result => sliceCachedEventsPage(result, requested));
  }
}
