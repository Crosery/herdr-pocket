/**
 * Pure domain helpers extracted from `components/chat.tsx` to keep the chat timeline
 * well below the file-size ratchet cap without line cramming:
 * - Todo-tool detection and structured entry extraction
 * - Friendly tool display metadata & semantic chip palette
 * - Pending-send follow deadline scheduler & bounded warm fold-cache LRU
 * - Model label & clickable file target normalization
 */
import {
  extractUserVisibleMessagePayload,
  isAsyncUserVisibleMessageToolName,
  isQuestionToolName,
  isUserVisibleMessageToolName,
  parseUserVisibleToolResult,
  type Agent,
} from "@herdr-pocket/protocol";
import {
  extractMobileTodoEntries,
  type MobileIncrementalFoldCache,
  type MobileParsedTodoEntry,
  type ToolCall,
  type ToolResult,
} from "./chatFold";
import { parseClickableFileTarget, type ParsedFileTarget } from "./fileLinks";
import { isMobileSlashText } from "./mobileChatDedup";
import { classifyBackgroundTaskAction } from "./mobileMusePhysics";
import type { PendingSend } from "./store";
import { statusColors, type Palette } from "../theme/tokens";

const MOBILE_TODO_TOOL_NAME_RE =
  /^(?:todo_?write|write_?todos|update_?plan|plan_?update|update_?steps|update_?todo_?list|todo_?list|task_?create|task_?update|todo)$/i;

export function isMobileTodoToolName(name: string): boolean {
  const clean = name.trim();
  if (!clean) return false;
  const tail = clean.split(/[:./]/).pop() ?? clean;
  return MOBILE_TODO_TOOL_NAME_RE.test(clean) || MOBILE_TODO_TOOL_NAME_RE.test(tail);
}

export function extractMobileToolTodoEntries(name: string, input: unknown): MobileParsedTodoEntry[] {
  if (!isMobileTodoToolName(name)) return [];
  const extracted = extractMobileTodoEntries(input);
  if (extracted.length > 0) return extracted;
  let obj: Record<string, unknown> | null = null;
  if (input && typeof input === "object" && !Array.isArray(input)) {
    obj = input as Record<string, unknown>;
  } else if (typeof input === "string") {
    const trimmed = input.trim();
    if (trimmed.startsWith("{")) {
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          obj = parsed as Record<string, unknown>;
        }
      } catch {
        obj = null;
      }
    }
  }
  if (!obj) return [];
  if (Array.isArray(obj.ops) && obj.ops.length > 0) {
    const opsOut: MobileParsedTodoEntry[] = [];
    for (const rawOp of obj.ops) {
      if (!rawOp || typeof rawOp !== "object" || Array.isArray(rawOp)) continue;
      const rec = rawOp as Record<string, unknown>;
      const nested = extractMobileTodoEntries(rec);
      if (nested.length > 0) {
        opsOut.push(...nested);
        continue;
      }
      const text = String(rec.content ?? rec.subject ?? rec.step ?? rec.description ?? rec.task ?? rec.title ?? "").trim();
      if (!text) continue;
      const status = String(rec.status ?? "").toLowerCase();
      if (status === "deleted" || status === "cancelled") continue;
      const opKind = String(rec.op ?? "").trim().toLowerCase();
      opsOut.push({
        text,
        done: status === "completed" || status === "done" || opKind === "done" || opKind === "complete" || opKind === "completed",
        active: status === "in_progress" || status === "active" || opKind === "start" || opKind === "in_progress",
      });
    }
    if (opsOut.length > 0) return opsOut;
  }
  const singleText = String(obj.subject ?? obj.content ?? obj.title ?? obj.description ?? "").trim();
  if (!singleText) return [];
  const status = String(obj.status ?? "").toLowerCase();
  if (status === "deleted" || status === "cancelled") return [];
  return [
    {
      text: singleText,
      done: status === "completed" || status === "done" || obj.completed === true || obj.done === true,
      active: status === "in_progress" || status === "active",
    },
  ];
}

export interface MobileMessageToolState {
  label: string;
  preview: string;
  statusKind: "sending" | "failed" | "undelivered";
  statusLabel: "发送中" | "发送失败" | "未发出";
  isError: boolean;
}

const MESSAGE_TOOL_PREVIEW_MAX_CHARS = 120;

function formatMessageToolPreview(raw: string): string {
  const normalized = raw.replace(/\r\n?/g, "\n").replace(/\s+/g, " ").trim();
  if (!normalized) return "";
  const chars = [...normalized];
  return chars.length > MESSAGE_TOOL_PREVIEW_MAX_CHARS
    ? `${chars.slice(0, MESSAGE_TOOL_PREVIEW_MAX_CHARS - 1).join("")}…`
    : normalized;
}

/**
 * Computes human-facing summary and delivery status for an unpromoted known user-visible
 * message tool (`send_message_to_user_async`, etc.). Never exposes raw `{"message":...}` JSON
 * and never uses misleading labels such as "待确认" or "异步同步".
 */
export function describeMobileMessageToolState(
  call: Pick<ToolCall, "name" | "input">,
  result?: Pick<ToolResult, "output" | "is_error">,
  orphaned?: boolean,
): MobileMessageToolState | null {
  if (!isUserVisibleMessageToolName(call.name)) return null;
  const extracted = extractUserVisibleMessagePayload(call.input);
  const preview = extracted?.text ? formatMessageToolPreview(extracted.text) : "";
  if (!result && !orphaned) {
    return {
      label: "发送消息",
      preview,
      statusKind: "sending",
      statusLabel: "发送中",
      isError: false,
    };
  }
  if (result) {
    const parsed = parseUserVisibleToolResult(
      result.output,
      Boolean(result.is_error),
      isAsyncUserVisibleMessageToolName(call.name),
    );
    if (result.is_error || parsed.deliveryState === "failed") {
      return {
        label: "发送消息",
        preview,
        statusKind: "failed",
        statusLabel: "发送失败",
        isError: true,
      };
    }
    if (parsed.deliveryState === "rejected" || !parsed.confirmed) {
      return {
        label: "发送消息",
        preview,
        statusKind: "undelivered",
        statusLabel: "未发出",
        isError: true,
      };
    }
  }
  return {
    label: "发送消息",
    preview,
    statusKind: "undelivered",
    statusLabel: "未发出",
    isError: false,
  };
}

export function friendlyToolMeta(
  name: string,
  p: Palette,
  input?: unknown,
): {
  label: string;
  icon:
    | "console-line"
    | "file-edit-outline"
    | "file-document-outline"
    | "magnify"
    | "web"
    | "robot-outline"
    | "format-list-checks"
    | "wrench-outline"
    | "close-circle-outline"
    | "keyboard-return"
    | "message-text-outline";
  bg: string;
  fg: string;
} {
  const bgTask = classifyBackgroundTaskAction(name, input);
  if (bgTask) {
    return {
      label: bgTask.label,
      icon: bgTask.icon,
      bg: bgTask.isCancel ? p.errorContainer : p.surface2,
      fg: bgTask.isCancel ? p.error : p.muted,
    };
  }
  const n = name.trim().toLowerCase();
  if (/^(bash|shell|exec|run_command|command|command_status|send_command_input|terminal)$/.test(n)) {
    const c = statusColors("working", p);
    return { label: "执行命令", icon: "console-line", bg: c.bg, fg: c.fg };
  }
  if (/^(read|read_file|view_file|view_file_outline|view_code_item|list_dir|files\.read|files\.list|cat)$/.test(n)) {
    return { label: "读取文件", icon: "file-document-outline", bg: p.dark ? "#22394D" : "#E5F3FF", fg: p.dark ? "#9CD0FA" : "#2D6A9E" };
  }
  if (/^(write|write_file|create_file)$/.test(n)) {
    return { label: "创建文件", icon: "file-edit-outline", bg: p.dark ? "#473026" : "#FFEADF", fg: p.dark ? "#FFB88F" : "#B0522A" };
  }
  if (/^(edit|edit_file|multiedit|apply_patch|replace_file_content|multi_replace_file_content)$/.test(n)) {
    return { label: "修改代码", icon: "file-edit-outline", bg: p.dark ? "#473026" : "#FFEADF", fg: p.dark ? "#FFB88F" : "#B0522A" };
  }
  if (/^(grep|glob|search|grep_search|find_by_name|ripgrep|rg|find)$/.test(n)) {
    return { label: "搜索代码", icon: "magnify", bg: p.dark ? "#22394D" : "#E5F3FF", fg: p.dark ? "#9CD0FA" : "#2D6A9E" };
  }
  if (/^(webfetch|websearch|search_web|read_url_content|fetch)$/.test(n)) {
    return { label: "浏览网页", icon: "web", bg: p.dark ? "#22394D" : "#E5F3FF", fg: p.dark ? "#9CD0FA" : "#2D6A9E" };
  }
  if (/^(task|agent|invoke_subagent|send_message|spawn_agent|subagent)$/.test(n)) {
    return { label: "子任务", icon: "robot-outline", bg: p.accentContainer, fg: p.primary };
  }
  if (isMobileTodoToolName(n)) {
    return { label: "更新清单", icon: "format-list-checks", bg: p.lavenderContainer, fg: p.dusk };
  }
  if (isQuestionToolName(n)) {
    return { label: "向你确认", icon: "format-list-checks", bg: p.accentContainer, fg: p.primary };
  }
  if (isUserVisibleMessageToolName(name)) {
    return { label: "发送消息", icon: "message-text-outline", bg: p.accentContainer, fg: p.primary };
  }
  return { label: name, icon: "wrench-outline", bg: p.lavenderContainer, fg: p.dusk };
}

/** Translucent porcelain / smoked-obsidian task chip tokens with semantic status dot. */
export function tacticalChipLook(p: Palette, tone: "sky" | "jade" | "amber" | "vermilion" | "neutral") {
  const dot =
    tone === "amber" ? (p.dark ? "#F59E0B" : "#D97706")
    : tone === "sky" ? (p.dark ? "#38BDF8" : "#0284C7")
    : tone === "jade" ? (p.dark ? "#10B981" : "#059669")
    : tone === "vermilion" ? (p.dark ? "#F87171" : "#DC2626")
    : (p.dark ? "#9CA3AF" : "#525C6B");
  return {
    bg: p.dark ? "rgba(26, 30, 40, 0.90)" : "rgba(247, 248, 250, 0.94)",
    pressedBg: p.dark ? "#252B39" : "#EBEEF4",
    border: p.dark ? "#2A3040" : "#DCE1EA",
    dot,
  };
}

export function shortModelLabel(model?: string): string {
  const raw = (model ?? "").trim();
  if (!raw) return "";
  const base = raw.includes("/") ? raw.slice(raw.lastIndexOf("/") + 1) : raw;
  return base.replace(/-\d{8}$/, "");
}

export function toParsedFileTarget(rawPath: string): ParsedFileTarget {
  const clean = rawPath.trim().replace(/^["'`<]+|["'`>]+$/g, "");
  const parsed = parseClickableFileTarget(clean);
  if (parsed) return parsed;
  const cut = Math.max(clean.lastIndexOf("/"), clean.lastIndexOf("\\"));
  return {
    path: clean,
    displayName: cut >= 0 ? clean.slice(cut + 1) || clean : clean,
    dirPath: cut > 0 ? clean.slice(0, cut) : cut === 0 ? "/" : "",
    isAbsolute: clean.startsWith("/") || clean.startsWith("~/") || /^[A-Za-z]:[\\/]/.test(clean),
  };
}

/** Named TTL / grace boundaries mirroring `mobileChatDedup.ts` for precision one-shot followSends deadlines. */
export const FOLLOW_DEADLINE_MARGIN_MS = 100;
export const FOLLOW_MAX_TIMER_DELAY_MS = 2 * 3_600_000;
const FOLLOW_SLASH_SENT_TTL_MS = 8_000;
const FOLLOW_WAIT_GRACE_MS = 10_000;
const FOLLOW_SHORT_GRACE_MS = 15_000;
const FOLLOW_AWAIT_MS = 60_000;
const FOLLOW_SENT_TTL_MS = 3 * 60_000;
const FOLLOW_ECHO_KEEP_MS = 15 * 60_000;
const FOLLOW_FAILED_TTL_MS = 30 * 60_000;
const FOLLOW_QUEUED_TTL_MS = 2 * 3_600_000;
const MOBILE_WARM_FOLD_CACHE_MAX = 16;

const warmMobileFoldCache = new Map<string, MobileIncrementalFoldCache>();

export function getWarmMobileFoldCache(key: string): MobileIncrementalFoldCache | null {
  const hit = warmMobileFoldCache.get(key);
  if (!hit) return null;
  warmMobileFoldCache.delete(key);
  warmMobileFoldCache.set(key, hit);
  return hit;
}

export function setWarmMobileFoldCache(key: string, cache: MobileIncrementalFoldCache): void {
  warmMobileFoldCache.delete(key);
  warmMobileFoldCache.set(key, cache);
  if (warmMobileFoldCache.size > MOBILE_WARM_FOLD_CACHE_MAX) {
    const oldest = warmMobileFoldCache.keys().next().value;
    if (oldest !== undefined) warmMobileFoldCache.delete(oldest);
  }
}

export function computeNextPendingFollowDeadlineMs(
  sendsAll: readonly PendingSend[] | undefined,
  awaiting: boolean,
  agentStatus: Agent["status"],
  nowMs: number,
): number | null {
  if (!sendsAll?.length) return null;
  let earliest = Infinity;
  const consider = (ts: number) => {
    if (ts > nowMs && ts < earliest) earliest = ts;
  };
  let latestNonFailedTs = 0;
  for (let i = 0; i < sendsAll.length; i += 1) {
    const x = sendsAll[i]!;
    if (x.state !== "failed" && x.ts > latestNonFailedTs) latestNonFailedTs = x.ts;
    if (x.echo) {
      consider(x.ts + FOLLOW_ECHO_KEEP_MS);
      continue;
    }
    const sinceSent = x.sentAt ?? x.ts;
    if (x.state === "queued") {
      if (x.waiting && agentStatus !== "working") consider(sinceSent + FOLLOW_WAIT_GRACE_MS);
      consider(x.ts + FOLLOW_QUEUED_TTL_MS);
    } else if (x.state === "sent") {
      if (isMobileSlashText(x.text)) {
        consider(sinceSent + FOLLOW_SLASH_SENT_TTL_MS);
      } else {
        if (!x.waiting) consider(sinceSent + FOLLOW_SHORT_GRACE_MS);
        consider(sinceSent + FOLLOW_SENT_TTL_MS);
      }
    } else if (x.state === "uncertain") {
      if (isMobileSlashText(x.text)) consider(x.ts + FOLLOW_SHORT_GRACE_MS);
      consider(x.ts + FOLLOW_FAILED_TTL_MS);
    } else if (x.state === "failed") {
      consider(x.ts + FOLLOW_FAILED_TTL_MS);
    }
  }
  if (awaiting && latestNonFailedTs > 0) {
    consider(latestNonFailedTs + (agentStatus === "blocked" ? FOLLOW_SHORT_GRACE_MS : FOLLOW_AWAIT_MS));
  }
  return Number.isFinite(earliest) ? earliest : null;
}
