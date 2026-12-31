import { randomUUID } from "node:crypto";
import { AcpRouteFailure, type AcpDestination } from "./acpDeviceRouter.ts";
import { ACP_CANCEL_RPC_TIMEOUT_MS, ACP_MAX_IMAGE_BASE64_CHARS, ACP_MAX_PROMPT_IMAGES, ASSISTANT_ATTACHMENT_LIMITS, computeSafeToolMarkupStreamPrefix, formatUserModelDisplayName, normalizeAcpFallbacksOnPrimarySwitch, parseTextualToolCalls, stripModelToolCallMarkup, type AcpFallbackCandidate, type AcpPromptImageBlock, type AcpPromptStreamEvent, type AssistantAcpConfig, type AssistantTraceStep, type Device, type RpcParams, type RpcResult } from "@herdr-pocket/protocol";
import type { ContentBlock, Llm, LlmRequest, LlmResult, Msg, ToolDef } from "./llm.ts";
import { buildAcpRecoveryContext, formatAcpRoundPrompt } from "./acpRoundPrompt.ts";
export { formatAcpRoundPrompt } from "./acpRoundPrompt.ts";
import { AcpStreamDeadlineError, filterRealAcpToolSteps, formatAcpFailureMessage, formatAcpFallbackBusyLabel, formatAcpFallbackNoticeReason, resolveAcpFirstTokenTimeoutMs, runAcpPromptWithHeartbeat, selectNextAcpFallbackCandidate } from "./acpStreamDeadline.ts";
import { isPotentialQuietPrefix } from "./quietRuns.ts";
import { clip, oneLine } from "./speech.ts";

export interface ParsedAcpToolCalls {
  calls: Array<Extract<ContentBlock, { type: "tool_use" }>>;
  cleanText: string;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

function tryExtractToolCallsFromJsonCandidate(
  candidate: string,
  allowedToolNames: ReadonlySet<string>,
  seqPrefix: string,
): Array<Extract<ContentBlock, { type: "tool_use" }>> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(candidate);
  } catch {
    return null;
  }
  if (!isPlainObject(parsed) || !Array.isArray(parsed.tool_calls) || parsed.tool_calls.length === 0) {
    return null;
  }
  const calls: Array<Extract<ContentBlock, { type: "tool_use" }>> = [];
  for (let i = 0; i < parsed.tool_calls.length; i++) {
    const raw = parsed.tool_calls[i];
    if (!isPlainObject(raw) || typeof raw.name !== "string") continue;
    const name = raw.name.trim();
    if (!name || !allowedToolNames.has(name)) continue;
    const rawInput = raw.input ?? raw.arguments ?? raw.args ?? {};
    let input: Record<string, unknown> = {};
    if (isPlainObject(rawInput)) {
      input = rawInput;
    } else if (typeof rawInput === "string" && rawInput.trim()) {
      try {
        const parsedInput = JSON.parse(rawInput);
        if (isPlainObject(parsedInput)) input = parsedInput;
      } catch {
        // Ignore malformed stringified tool arguments and fall back to empty object.
      }
    }
    const id = typeof raw.id === "string" && raw.id.trim() ? raw.id.trim() : `${seqPrefix}_${i + 1}`;
    calls.push({ type: "tool_use", id, name, input });
  }
  return calls.length > 0 ? calls : null;
}

/**
 * Scans forward from `openBraceIdx` (`{`) to its matching closing `}`, accurately tracking
 * JSON string literals and backslash escapes so trailing prose containing `}` or strings
 * containing braces never break JSON extraction.
 */
function findBalancedJsonObjectEnd(text: string, openBraceIdx: number): number {
  if (openBraceIdx < 0 || text[openBraceIdx] !== "{") return -1;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = openBraceIdx; i < text.length; i += 1) {
    const ch = text[i]!;
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/**
 * Parses structured Relay tool-call envelopes emitted by local ACP coding agent harnesses:
 *   {"tool_calls":[{"name":"browser_act","input":{"device":"家里的 Mac","op":"open","url":"..."}}]}
 * Supports raw JSON, fenced ```json blocks, and brief natural prose preceding/following a JSON envelope.
 */
export function parseAcpStructuredToolCalls(
  rawText: string,
  allowedToolNames: ReadonlySet<string>,
  seqPrefix = "acp_call",
): ParsedAcpToolCalls {
  const trimmed = rawText.trim();
  if (!trimmed) return { calls: [], cleanText: rawText };
  if (trimmed.includes("tool_calls") && allowedToolNames.size > 0) {
    if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
      const direct = tryExtractToolCallsFromJsonCandidate(trimmed, allowedToolNames, seqPrefix);
      if (direct) return { calls: direct, cleanText: "" };
    }
    const fenceRe = /```(?:json)?\s*([\s\S]*?)```/gi;
    let match: RegExpExecArray | null;
    while ((match = fenceRe.exec(rawText)) !== null) {
      const inner = (match[1] ?? "").trim();
      if (!inner.includes("tool_calls")) continue;
      const fencedCalls = tryExtractToolCallsFromJsonCandidate(inner, allowedToolNames, seqPrefix);
      if (fencedCalls) {
        return { calls: fencedCalls, cleanText: `${rawText.slice(0, match.index)}${rawText.slice(match.index + match[0].length)}`.trim() };
      }
    }
    let searchPos = 0;
    while (searchPos < rawText.length) {
      const markerIdx = rawText.indexOf('"tool_calls"', searchPos);
      if (markerIdx < 0) break;
      let braceCursor = markerIdx - 1;
      while (braceCursor >= 0) {
        const braceStart = rawText.lastIndexOf("{", braceCursor);
        if (braceStart < 0) break;
        const braceEnd = findBalancedJsonObjectEnd(rawText, braceStart);
        if (braceEnd > markerIdx) {
          const sliceCalls = tryExtractToolCallsFromJsonCandidate(rawText.slice(braceStart, braceEnd + 1).trim(), allowedToolNames, seqPrefix);
          if (sliceCalls) {
            return { calls: sliceCalls, cleanText: `${rawText.slice(0, braceStart)}${rawText.slice(braceEnd + 1)}`.trim() };
          }
        }
        braceCursor = braceStart - 1;
      }
      searchPos = markerIdx + '"tool_calls"'.length;
    }
  }
  const textual = parseTextualToolCalls(rawText, allowedToolNames, seqPrefix);
  return { calls: textual.calls, cleanText: textual.cleanText };
}

/**
 * Computes the prefix of `rawStreamed` that is guaranteed NOT to be part of a Relay
 * `{"tool_calls":[...]}` JSON envelope (or fenced ```json tool_calls block), holding back
 * ambiguous trailing `{` / ```` prefixes until subsequent chunks disambiguate them.
 */
export function computeSafeStreamedTextPrefix(rawStreamed: string): string {
  if (!rawStreamed) return "";
  const leadingTrimmed = rawStreamed.trimStart();
  if (isPotentialQuietPrefix(leadingTrimmed)) return "";
  const compactLeading = leadingTrimmed.replace(/\s+/g, "");
  if ("{\"tool_calls\":".startsWith(compactLeading) || compactLeading.startsWith("{\"tool_calls\"")) return "";
  if ("```json{\"tool_calls\"".startsWith(compactLeading) || /^```(?:json)?\{\"tool_calls\"/i.test(compactLeading)) return "";

  // Cut at any already-confirmed mid-message tool_calls JSON or fenced block
  let cutAt = rawStreamed.length;
  const markerIdx = rawStreamed.indexOf('"tool_calls"');
  if (markerIdx >= 0) {
    const braceIdx = rawStreamed.lastIndexOf("{", markerIdx);
    const fenceIdx = rawStreamed.lastIndexOf("```", braceIdx >= 0 ? braceIdx : markerIdx);
    if (fenceIdx >= 0 && rawStreamed.slice(fenceIdx, markerIdx).trim().length <= 16) {
      cutAt = Math.min(cutAt, fenceIdx);
    } else if (braceIdx >= 0) {
      cutAt = Math.min(cutAt, braceIdx);
    } else {
      cutAt = Math.min(cutAt, markerIdx);
    }
  }

  const candidate = computeSafeToolMarkupStreamPrefix(rawStreamed.slice(0, cutAt));
  // Hold back ambiguous trailing partial prefix of ````json{"tool_calls"` or `{"tool_calls"`
  const tailWindow = candidate.slice(Math.max(0, candidate.length - 36));
  const fenceStart = tailWindow.indexOf("`");
  if (fenceStart >= 0) {
    const afterTick = tailWindow.slice(fenceStart).replace(/\s+/g, "").toLowerCase();
    if ('```json{"tool_calls":'.startsWith(afterTick) || '```{"tool_calls":'.startsWith(afterTick)) {
      return candidate.slice(0, candidate.length - (tailWindow.length - fenceStart)).trimEnd();
    }
  }
  const braceTail = tailWindow.lastIndexOf("{");
  if (braceTail >= 0) {
    const afterBrace = tailWindow.slice(braceTail).replace(/\s+/g, "");
    if ('{"tool_calls":'.startsWith(afterBrace)) {
      const beforeBrace = candidate.slice(0, candidate.length - (tailWindow.length - braceTail));
      return beforeBrace.replace(/```(?:json)?\s*$/i, "").trimEnd();
    }
  }
  return candidate;
}

const HIGH_LEVERAGE_INTERACTIVE_TOOLS = new Set([
  "browser_act",
  "computer_act",
  "action_chain",
  "run_action_chain",
  "web_search",
  "fetch_webpage",
]);

/** Parameter and description summary budgets for ACP Relay Tool Bridge prompts. */
const TOOL_SCHEMA_SUMMARY_LIMITS = {
  defaultMaxProps: 10,
  interactiveMaxProps: 64,
  defaultMaxDescChars: 64,
  interactiveMaxDescChars: 240,
} as const;

const BROWSER_ACT_CHAINING_HINT =
  '多步操作优先 op="batch" 传 actions，支持 screenshotAfter/visualDiffAfter/snapshotAfter。';

function compactNonInteractiveDescription(raw: string, maxChars: number): string {
  const single = oneLine(raw || "");
  if (!single) return "";
  if (single.length <= maxChars) return single;
  const firstClauseEnd = single.search(/[。；;]/);
  if (firstClauseEnd > 0 && firstClauseEnd <= maxChars) {
    return single.slice(0, firstClauseEnd);
  }
  return clip(single, maxChars);
}

export function summarizeToolSchema(tool: ToolDef): string {
  const schema = isPlainObject(tool.input_schema) ? tool.input_schema : {};
  const props = isPlainObject(schema.properties) ? Object.keys(schema.properties) : [];
  const reqSet = new Set(Array.isArray(schema.required) ? schema.required.filter((x): x is string => typeof x === "string") : []);
  const isInteractive = HIGH_LEVERAGE_INTERACTIVE_TOOLS.has(tool.name);
  const maxProps = isInteractive ? TOOL_SCHEMA_SUMMARY_LIMITS.interactiveMaxProps : TOOL_SCHEMA_SUMMARY_LIMITS.defaultMaxProps;
  const maxDescChars = isInteractive
    ? TOOL_SCHEMA_SUMMARY_LIMITS.interactiveMaxDescChars
    : TOOL_SCHEMA_SUMMARY_LIMITS.defaultMaxDescChars;
  const propSummary = props
    .slice(0, maxProps)
    .map((k) => (reqSet.has(k) ? `${k}*` : k))
    .join(isInteractive ? "," : ",");
  const baseDesc = isInteractive
    ? clip(oneLine(tool.description || ""), maxDescChars)
    : compactNonInteractiveDescription(tool.description || "", maxDescChars);
  const needsBrowserChainHint =
    tool.name === "browser_act" &&
    (!baseDesc.includes("batch") || !baseDesc.includes("screenshotAfter"));
  const desc = needsBrowserChainHint
    ? baseDesc
      ? `${baseDesc} ${BROWSER_ACT_CHAINING_HINT}`
      : BROWSER_ACT_CHAINING_HINT
    : baseDesc;
  return `- ${tool.name}(${propSummary}): ${desc}`;
}

export interface SplitAcpSystemResult {
  stableSystem: string;
  volatileContext: string;
}

const VOLATILE_STATUS_HEADING_RE = /^(?:# 现况[（(][^\n]*[）)]|# 本轮实时上下文)\s*$/;
const VOLATILE_RECALLED_MEMORY_HEADER_RE = /^当前话题联想到的记忆：\s*$/;
const MEMORY_SECTION_HEADING_RE = /^# 关于你我记着的事\s*$/;
const MEMORY_BOUNDARY_LINE_RE = /^使用边界：/;
const LEGACY_SOURCE_CHANNEL_TAG_RE = /^\[来源渠道/;
const VOLATILE_ORIGIN_METADATA_TAG_RE = /^\[消息来源元数据[：:]/;
const VOLATILE_TIER2_DIRECTIVE_RE = /^-\s*\*\*本轮已检测到\s*Tier\s*2\s*紧急信号/;

/**
 * Separates byte-stable system instructions (persona, rules, frozen core memory, tool protocol)
 * from per-minute / per-turn volatile context (`# 现况（HH:MM 的快照）`, `当前话题联想到的记忆：`,
 * `[消息来源元数据：...]`, and per-turn Tier 2 urgent routing lines).
 * Preserves legacy `[来源渠道...]` tags outside `# 现况` for backwards ACP contract compatibility.
 */
export function splitAcpStableSystemAndVolatileContext(system: string): SplitAcpSystemResult {
  if (!system) return { stableSystem: "", volatileContext: "" };
  const lines = system.split("\n");
  const stableLines: string[] = [];
  const volatileChunks: string[] = [];

  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    const trimmed = line.trim();
    if (VOLATILE_STATUS_HEADING_RE.test(line)) {
      const chunk: string[] = [line];
      i += 1;
      while (
        i < lines.length &&
        !/^#{1,6}\s+/.test(lines[i]!) &&
        !LEGACY_SOURCE_CHANNEL_TAG_RE.test(lines[i]!.trim()) &&
        !VOLATILE_ORIGIN_METADATA_TAG_RE.test(lines[i]!.trim())
      ) {
        const sub = lines[i]!;
        if (/^\[当前消息发送设备[：:]/.test(sub.trim())) {
          // Verified client-device binding only changes on cross-device switches (not per-minute);
          // preserve in stableSystem so ACP system + prompt both stay device-accurate without breaking KV cache.
          stableLines.push(sub);
        } else {
          chunk.push(sub);
        }
        i += 1;
      }
      const trimmedChunk = chunk.join("\n").trim();
      if (trimmedChunk) volatileChunks.push(trimmedChunk);
      continue;
    }

    if (VOLATILE_RECALLED_MEMORY_HEADER_RE.test(line)) {
      const chunk: string[] = [line];
      i += 1;
      while (i < lines.length) {
        const nextLine = lines[i]!;
        if (
          MEMORY_BOUNDARY_LINE_RE.test(nextLine) ||
          /^#{1,6}\s+/.test(nextLine) ||
          LEGACY_SOURCE_CHANNEL_TAG_RE.test(nextLine.trim()) ||
          VOLATILE_ORIGIN_METADATA_TAG_RE.test(nextLine.trim()) ||
          nextLine.trim() === ""
        ) {
          break;
        }
        chunk.push(nextLine);
        i += 1;
      }
      const trimmedChunk = chunk.join("\n").trim();
      if (trimmedChunk) volatileChunks.push(trimmedChunk);
      let lastNonEmptyIdx = stableLines.length - 1;
      while (lastNonEmptyIdx >= 0 && stableLines[lastNonEmptyIdx]!.trim() === "") {
        lastNonEmptyIdx -= 1;
      }
      if (
        lastNonEmptyIdx >= 0 &&
        MEMORY_SECTION_HEADING_RE.test(stableLines[lastNonEmptyIdx]!) &&
        i < lines.length &&
        MEMORY_BOUNDARY_LINE_RE.test(lines[i]!)
      ) {
        stableLines.splice(lastNonEmptyIdx);
        volatileChunks.push(lines[i]!.trim());
        i += 1;
      }
      continue;
    }

    if (VOLATILE_ORIGIN_METADATA_TAG_RE.test(trimmed) || VOLATILE_TIER2_DIRECTIVE_RE.test(trimmed)) {
      volatileChunks.push(line);
      i += 1;
      continue;
    }

    stableLines.push(line);
    i += 1;
  }

  const stableSystem = stableLines
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  const volatileContext = volatileChunks.join("\n\n").trim();
  return { stableSystem, volatileContext };
}

/**
 * ACP harnesses known to enter runaway native-tool loops (`bash("true")`, disk-wide `grep`)
 * when paired with Relay-owned JSON tool loops. Only these harnesses isolate native tools;
 * all other harnesses (Claude Code, Codex, OMP, Antigravity, Pi, OpenCode, etc.) retain full
 * native tool capabilities under `acpToolPolicy` so local skills (`lark-cli`, `gh`, `git`) keep working.
 */
export const HARNESSES_REQUIRING_NATIVE_TOOL_ISOLATION: ReadonlySet<string> = new Set([
  "workbuddy",
  "codebuddy",
]);

export function shouldDisableAcpNativeTools(
  harness: string | undefined,
  hasRelayTools: boolean,
): boolean {
  if (!hasRelayTools || !harness) return false;
  return HARNESSES_REQUIRING_NATIVE_TOOL_ISOLATION.has(harness.trim().toLowerCase());
}

export function buildAcpSystemWithRelayToolProtocol(
  baseSystem: string,
  tools: readonly ToolDef[],
  opts?: { disableNativeTools?: boolean },
): string {
  if (!tools.length) return baseSystem;
  const toolLines = tools.map(summarizeToolSchema).join("\n");
  const isolateNative = opts?.disableNativeTools !== false;
  const nativeToolGuidance = isolateNative
    ? "禁止调用自身内置的 Shell/Bash/终端/文件/搜索/网页工具（严禁 true/grep/find 等空操作或扫描）；均以纯文本 JSON 交给中枢执行。"
    : "跨设备中枢工具用上述纯文本 JSON 调用；本机命令或本地技能（lark-cli/gh/git）可照常使用，严禁 true 等空操作。";
  return [
    baseSystem,
    "",
    "## 中枢工具协议",
    '需要调用跨设备中枢工具时仅输出纯文本 JSON：{"tool_calls":[{"name":"工具名","input":{"参数":"值"}}]}；闲聊或无需工具时直接中文回复，不暴露 JSON。',
    nativeToolGuidance,
    "可用工具（*必填）：",
    toolLines,
  ].join("\n");
}

function normalizeAcpToolStatus(raw?: string): AssistantTraceStep["status"] {
  const s = (raw ?? "").trim().toLowerCase();
  if (s === "completed" || s === "done" || s === "ok" || s === "succeeded" || s === "success") {
    return "done";
  }
  if (s === "failed" || s === "error" || s === "cancelled" || s === "canceled") {
    return "error";
  }
  return "running";
}

export const ACP_GENERIC_TOOL_STEP_TITLE = "执行操作步骤";

/** Bounded text budgets for humanized ACP tool steps in trace rows and busy indicators. */
const ACP_TOOL_TRACE_LIMITS = {
  maxTitleChars: 88,
  maxDetailChars: 160,
  maxBusyLabelChars: 40,
} as const;

const KNOWN_ACP_TOOL_ACTIONS: Readonly<Record<string, { label: string; kind: string }>> = {
  read: { label: "读取文件", kind: "read" },
  read_file: { label: "读取文件", kind: "read" },
  readfile: { label: "读取文件", kind: "read" },
  view_file: { label: "读取文件", kind: "read" },
  view: { label: "读取文件", kind: "read" },
  open_file: { label: "读取文件", kind: "read" },
  cat: { label: "读取文件", kind: "read" },
  read_notebook: { label: "读取文件", kind: "read" },
  inspect_workspace: { label: "读取文件", kind: "read" },
  edit: { label: "编辑文件", kind: "edit" },
  edit_file: { label: "编辑文件", kind: "edit" },
  write: { label: "编辑文件", kind: "edit" },
  write_file: { label: "编辑文件", kind: "edit" },
  create_file: { label: "编辑文件", kind: "edit" },
  str_replace: { label: "编辑文件", kind: "edit" },
  str_replace_editor: { label: "编辑文件", kind: "edit" },
  apply_patch: { label: "编辑文件", kind: "edit" },
  patch: { label: "编辑文件", kind: "edit" },
  multi_edit: { label: "编辑文件", kind: "edit" },
  notebook_edit: { label: "编辑文件", kind: "edit" },
  replace_file_content: { label: "编辑文件", kind: "edit" },
  bash: { label: "执行命令", kind: "command" },
  exec: { label: "执行命令", kind: "command" },
  shell: { label: "执行命令", kind: "command" },
  run_command: { label: "执行命令", kind: "command" },
  terminal: { label: "执行命令", kind: "command" },
  execute: { label: "执行命令", kind: "command" },
  execute_command: { label: "执行命令", kind: "command" },
  run_shell_command: { label: "执行命令", kind: "command" },
  sh: { label: "执行命令", kind: "command" },
  zsh: { label: "执行命令", kind: "command" },
  grep: { label: "搜索代码", kind: "search" },
  rg: { label: "搜索代码", kind: "search" },
  ripgrep: { label: "搜索代码", kind: "search" },
  search_files: { label: "搜索代码", kind: "search" },
  grep_search: { label: "搜索代码", kind: "search" },
  find_by_name: { label: "搜索代码", kind: "search" },
  glob: { label: "搜索代码", kind: "search" },
  find: { label: "搜索代码", kind: "search" },
  fd: { label: "搜索代码", kind: "search" },
  list_dir: { label: "搜索代码", kind: "search" },
  ls: { label: "搜索代码", kind: "search" },
  list_files: { label: "搜索代码", kind: "search" },
  ast_grep: { label: "搜索代码", kind: "search" },
  code_search: { label: "搜索代码", kind: "search" },
  web_search: { label: "联网搜索", kind: "search" },
  search: { label: "联网搜索", kind: "search" },
  search_web: { label: "联网搜索", kind: "search" },
  google_search: { label: "联网搜索", kind: "search" },
  internet_search: { label: "联网搜索", kind: "search" },
  fetch: { label: "读取网页", kind: "browser" },
  web_fetch: { label: "读取网页", kind: "browser" },
  fetch_webpage: { label: "读取网页", kind: "browser" },
  read_url: { label: "读取网页", kind: "browser" },
  read_url_content: { label: "读取网页", kind: "browser" },
  curl: { label: "读取网页", kind: "browser" },
  http_get: { label: "读取网页", kind: "browser" },
  browser_act: { label: "操作浏览器", kind: "browser" },
  browser_run: { label: "操作浏览器", kind: "browser" },
  browser_net: { label: "操作浏览器", kind: "browser" },
  browser: { label: "操作浏览器", kind: "browser" },
  computer_act: { label: "操作桌面", kind: "command" },
  computer: { label: "操作桌面", kind: "command" },
  desktop_act: { label: "操作桌面", kind: "command" },
  run_action_chain: { label: "操作桌面", kind: "command" },
  action_chain: { label: "操作桌面", kind: "command" },
  lsp: { label: "代码分析", kind: "read" },
  diagnostics: { label: "代码分析", kind: "read" },
  typecheck: { label: "代码分析", kind: "read" },
  definition: { label: "代码分析", kind: "read" },
  references: { label: "代码分析", kind: "read" },
  symbols: { label: "代码分析", kind: "read" },
  python: { label: "运行脚本", kind: "command" },
  py: { label: "运行脚本", kind: "command" },
  node: { label: "运行脚本", kind: "command" },
  eval: { label: "运行脚本", kind: "command" },
  run_script: { label: "运行脚本", kind: "command" },
  task: { label: "委派子任务", kind: "other" },
  subagent: { label: "委派子任务", kind: "other" },
  invoke_subagent: { label: "委派子任务", kind: "other" },
  delegate: { label: "委派子任务", kind: "other" },
  agent: { label: "委派子任务", kind: "other" },
  todo: { label: "梳理思路", kind: "think" },
  todo_write: { label: "梳理思路", kind: "think" },
  plan: { label: "梳理思路", kind: "think" },
  think: { label: "梳理思路", kind: "think" },
  sequential_thinking: { label: "梳理思路", kind: "think" },
  list_devices: { label: "查询设备与会话", kind: "read" },
  list_agents: { label: "查询设备与会话", kind: "read" },
  list_spaces: { label: "查询设备与会话", kind: "read" },
  list_launchers: { label: "查询设备与会话", kind: "read" },
  read_agent: { label: "查看会话记录", kind: "search" },
  read_session: { label: "查看会话记录", kind: "search" },
  search_sessions: { label: "查看会话记录", kind: "search" },
  list_sessions: { label: "查看会话记录", kind: "search" },
  send_to_agent: { label: "操作智能体会话", kind: "command" },
  press_keys: { label: "操作智能体会话", kind: "command" },
  create_agent: { label: "操作智能体会话", kind: "command" },
  herdr_do: { label: "操作智能体会话", kind: "command" },
};

const LOWERCASE_OR_SYMBOLIC_TOOL_ID_RE = /^(?:[a-z][a-z0-9_.:-]{1,63}|[a-zA-Z][a-zA-Z0-9]*[_.:-][a-zA-Z0-9_.:-]{1,62})$/;
const INLINE_TOOL_PREFIX_RE = /^([a-zA-Z][a-zA-Z0-9_.-]{1,40})(?:\s*:\s*|\s+)(.+)$/;

function lookupKnownAcpToolAction(raw?: string): { label: string; kind: string } | undefined {
  const clean = (raw ?? "").trim().toLowerCase();
  if (!clean) return undefined;
  if (KNOWN_ACP_TOOL_ACTIONS[clean]) return KNOWN_ACP_TOOL_ACTIONS[clean];
  const stripped = clean.replace(/^(?:default_api:|functions\.|tools\.|mcp__[^_]+__)/, "");
  return KNOWN_ACP_TOOL_ACTIONS[stripped];
}

function humanizeAcpToolKind(toolKind?: string): string | undefined {
  const k = (toolKind ?? "").trim().toLowerCase();
  if (!k) return undefined;
  if (k === "read") return "读取文件";
  if (k === "search") return "检索信息";
  if (k === "think") return "梳理思路";
  if (k === "edit" || k === "write") return "编辑文件";
  if (k === "execute" || k === "command" || k === "bash" || k === "terminal") return "执行命令";
  if (k === "browser" || k === "fetch" || k === "web") return "读取网页";
  return undefined;
}

export interface HumanizedAcpToolStep {
  title: string;
  baseTitle: string;
  kind?: string;
  detail?: string;
}

export function humanizeAcpToolStep(input: {
  title?: string;
  toolName?: string;
  toolKind?: string;
  detail?: string;
}): HumanizedAcpToolStep {
  const rawTitle = (input.title ?? "").trim();
  const rawToolName = (input.toolName ?? "").trim();
  const rawToolKind = (input.toolKind ?? "").trim();
  let cleanDetail = input.detail ? clip(oneLine(input.detail), ACP_TOOL_TRACE_LIMITS.maxDetailChars) : "";

  let baseTitle = "";
  let resolvedKind = rawToolKind || undefined;

  const knownByTitle = lookupKnownAcpToolAction(rawTitle);
  const knownByName = lookupKnownAcpToolAction(rawToolName);

  if (knownByTitle) {
    baseTitle = knownByTitle.label;
    resolvedKind ??= knownByTitle.kind;
  } else if (rawTitle && rawTitle !== ACP_GENERIC_TOOL_STEP_TITLE) {
    const inlineMatch = INLINE_TOOL_PREFIX_RE.exec(rawTitle);
    const knownInline = inlineMatch ? lookupKnownAcpToolAction(inlineMatch[1]) : undefined;
    if (knownInline && inlineMatch) {
      baseTitle = knownInline.label;
      resolvedKind ??= knownInline.kind;
      if (!cleanDetail && inlineMatch[2]?.trim()) {
        cleanDetail = clip(oneLine(inlineMatch[2]), ACP_TOOL_TRACE_LIMITS.maxDetailChars);
      }
    } else if (knownByName && rawTitle.toLowerCase() === rawToolName.toLowerCase()) {
      baseTitle = knownByName.label;
      resolvedKind ??= knownByName.kind;
    } else if (LOWERCASE_OR_SYMBOLIC_TOOL_ID_RE.test(rawTitle)) {
      baseTitle = `调用 ${rawTitle}`;
    } else {
      baseTitle = clip(oneLine(rawTitle), ACP_TOOL_TRACE_LIMITS.maxTitleChars);
    }
  } else if (knownByName) {
    baseTitle = knownByName.label;
    resolvedKind ??= knownByName.kind;
  } else if (rawToolName) {
    baseTitle = `调用 ${clip(oneLine(rawToolName), ACP_TOOL_TRACE_LIMITS.maxBusyLabelChars)}`;
  } else {
    baseTitle = humanizeAcpToolKind(rawToolKind) ?? ACP_GENERIC_TOOL_STEP_TITLE;
  }

  const displayTitle =
    cleanDetail && !baseTitle.includes(cleanDetail)
      ? clip(oneLine(`${baseTitle} · ${cleanDetail}`), ACP_TOOL_TRACE_LIMITS.maxTitleChars)
      : clip(oneLine(baseTitle), ACP_TOOL_TRACE_LIMITS.maxTitleChars);

  return {
    title: displayTitle,
    baseTitle: clip(oneLine(baseTitle), ACP_TOOL_TRACE_LIMITS.maxBusyLabelChars),
    ...(resolvedKind ? { kind: resolvedKind } : {}),
    ...(cleanDetail ? { detail: cleanDetail } : {}),
  };
}

interface SeenAcpToolState {
  title?: string;
  toolName?: string;
  toolKind?: string;
  detail?: string;
  step: AssistantTraceStep;
}

function selectAcpRoundMessages(
  messages: readonly Msg[],
  round: number,
  opts?: { statefulSession?: boolean },
): readonly Msg[] {
  if (messages.length === 0) return [];
  const latest = messages[messages.length - 1]!;
  if (round === 0 && messages.length > 1 && !opts?.statefulSession) {
    return messages.slice(Math.max(0, messages.length - 7));
  }
  return [latest];
}

const ACP_ALLOWED_IMAGE_MIME_SET = new Set<string>(ASSISTANT_ATTACHMENT_LIMITS.allowedImageMimes);

/**
 * Extracts validated base64 raster image blocks from the current ACP round so multimodal harnesses
 * receive real visual attachments instead of text-only stubs.
 *
 * Prioritizes the latest message in the round (preserving in-message order) so current-turn
 * multi-image uploads are never crowded out by older messages inside cold-start context windows.
 */
export function extractAcpPromptImages(
  messages: readonly Msg[],
  round: number,
  opts?: { statefulSession?: boolean },
): AcpPromptImageBlock[] {
  const selected = selectAcpRoundMessages(messages, round, opts);
  const perMessage: AcpPromptImageBlock[][] = [];
  let remaining = ACP_MAX_PROMPT_IMAGES;
  for (let i = selected.length - 1; i >= 0 && remaining > 0; i -= 1) {
    const msg = selected[i]!;
    if (!Array.isArray(msg.content)) continue;
    const msgImages: AcpPromptImageBlock[] = [];
    for (const block of msg.content) {
      if (msgImages.length >= remaining) break;
      if (block.type !== "image") continue;
      const mimeType = (block.mimeType ?? "").trim().toLowerCase();
      const data = (block.data ?? "").trim();
      if (!ACP_ALLOWED_IMAGE_MIME_SET.has(mimeType) || !data || data.length > ACP_MAX_IMAGE_BASE64_CHARS) {
        continue;
      }
      msgImages.push({ mimeType, data });
    }
    if (msgImages.length > 0) {
      perMessage.unshift(msgImages);
      remaining -= msgImages.length;
    }
  }
  return perMessage.flat();
}

export interface AcpBackedLlmDeps {
  sessionKey: string;
  timeoutMs: number;
  /** Optional streaming idle timeout override before resetting on heartbeats (defaults to `timeoutMs`). */
  idleTimeoutMs?: number;
  /** Optional total hard ceiling for actively streaming ACP turns (defaults to `max(idle*4, 300_000)`). */
  hardCeilingMs?: number;
  getAcpConfig: () => AssistantAcpConfig | undefined;
  resolveHostDevice: (cfg: AssistantAcpConfig, signal?: AbortSignal) => AcpDestination | Promise<AcpDestination>;
  currentOwner?: (device: Device | undefined, cfg: AssistantAcpConfig) => boolean;
  callAcpPrompt: (deviceId: string, params: RpcParams<"acp.prompt">, rpcTimeoutMs: number) => Promise<RpcResult<"acp.prompt">>;
  callAcpCancel?: (deviceId: string, params: RpcParams<"acp.cancel">, rpcTimeoutMs?: number) => Promise<unknown>;
  registerStream?: (streamId: string, deviceId: string, onEvent: (event: AcpPromptStreamEvent) => void) => () => void;
  hasStatefulSession?: (deviceId: string, sessionKey: string, harness: string) => boolean;
  markStatefulSession?: (deviceId: string, sessionKey: string, harness: string) => void;
  clearStatefulSession?: (deviceId: string, sessionKey: string, harness: string) => void;
  /** Returns true once after explicit user engine/model switch so hostd clears stale cooldown before trying primary. */
  consumeClearCooldown?: () => boolean;
  /** Optional notification when hostd rotates a stateful ACP session due to handoff or budget limits. */
  onSessionRotated?: (info: { harness: string; reason?: string }) => void;
  /**
   * When true, defer falling back to cloud HTTP LLM on a stale stateful-session timeout so
   * `Assistant.run()` can perform one emergency fresh-session ACP handoff retry first.
   */
  shouldDeferFallbackOnStaleTimeout?: () => boolean;
  /** Verified sender-device context injected on round 0 so stateful ACP sessions always know the exact sender device. */
  senderDeviceContext?: string;
  /** Returns whether automatic failover across backup engines & cloud models is enabled (defaults to true). */
  isAutoFailoverEnabled?: () => boolean;
  /** Resolves automatic backup local engines when Auto failover is ON and explicit fallbacks are empty. */
  resolveAutoFallbacks?: (
    hostDeviceId: string,
    primaryHarness: string,
  ) => readonly AcpFallbackCandidate[] | Promise<readonly AcpFallbackCandidate[]>;
  fallbackLlm?: Llm;
  onBusy?: (label: string) => void;
  onAcpSteps?: (steps: string[]) => void;
  onAcpToolStep?: (step: AssistantTraceStep) => void;
  onEvent?: (level: "info" | "warn", msg: string) => void;
}

function sanitizeAcpDiagReason(raw: unknown): string {
  const text = typeof raw === "string" ? raw.trim() : "";
  if (/^[a-z0-9_.:-]{1,64}$/i.test(text)) return text;
  if (/auth_required|unauthorized|\b401\b/i.test(text)) return "auth_required";
  if (/permission_required|forbidden|\b403\b/i.test(text)) return "permission_required";
  if (/rate[ _-]?limit|quota|\b429\b/i.test(text)) return "rate_limit";
  if (/first_token_timeout|timed?[-_ ]?out|\btimeout\b/i.test(text)) return "timeout";
  if (/model_unavailable/i.test(text)) return "model_unavailable";
  if (/harness_unavailable/i.test(text)) return "harness_unavailable";
  return "provider_error";
}

export function createAcpBackedLlm(deps: AcpBackedLlmDeps): Llm {
  let roundCounter = 0;
  let fellBackToHttpLlm = false;

  return async (req: LlmRequest): Promise<LlmResult> => {
    if (req.forceNewSession === true) {
      fellBackToHttpLlm = false;
    }
    if (fellBackToHttpLlm && deps.fallbackLlm) {
      return deps.fallbackLlm(req);
    }
    if (req.signal?.aborted) {
      throw new Error("cancelled");
    }

    const cfg = deps.getAcpConfig();
    const autoFailoverOn = deps.isAutoFailoverEnabled ? deps.isAutoFailoverEnabled() : true;
    const allowModelFallback = autoFailoverOn && cfg?.fallbackToModel !== false;
    if (!cfg?.harness) {
      if (allowModelFallback && deps.fallbackLlm) {
        const res = await deps.fallbackLlm(req);
        fellBackToHttpLlm = true;
        return res;
      }
      throw new Error("未选择可用的电脑智能体且未设置备用模型");
    }

    const emitFallbackNotice = (reasonLabel: string, fallbackModel: string) => {
      const fallbackLabel = formatUserModelDisplayName(fallbackModel, { fallback: fallbackModel });
      const title = `已切换至备用模型 ${fallbackLabel}`;
      deps.onAcpSteps?.([`${reasonLabel}，${title}`]);
      deps.onAcpToolStep?.({
        id: `acp-fallback-${roundCounter}-${Date.now()}`,
        kind: "note",
        title,
        detail: reasonLabel,
        status: "done",
      });
    };

    const recheckRoute = (device?: Device) => {
      if (req.signal?.aborted) throw new Error("cancelled");
      if (deps.currentOwner?.(device, cfg) === false || (deps.isAutoFailoverEnabled?.() ?? true) !== autoFailoverOn) {
        throw new AcpRouteFailure("changed");
      }
    };
    const runHttpFallback = async (
      primaryTag: string,
      busyReason: string,
      noticeReasonLabel: string,
    ): Promise<LlmResult> => {
      recheckRoute();
      deps.onBusy?.(formatAcpFallbackBusyLabel(busyReason));
      try {
        const fallbackRes = await deps.fallbackLlm!(req);
        fellBackToHttpLlm = true;
        emitFallbackNotice(noticeReasonLabel, fallbackRes.model);
        return fallbackRes;
      } catch (fallbackErr) {
        if (req.signal?.aborted) throw fallbackErr;
        const fbMsg = fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr ?? "");
        throw new Error(`${primaryTag}；备用模型回退失败：${clip(oneLine(fbMsg), 220)}`);
      }
    };

    const target = deps.resolveHostDevice(cfg, req.signal);
    const hostDev = target instanceof Promise ? await target : target;
    if (req.signal?.aborted) throw new Error("cancelled");
    if (!hostDev || hostDev instanceof AcpRouteFailure) {
      const why = hostDev?.message ?? "当前没有在线的电脑可运行本地智能体";
      deps.onEvent?.("warn", "ACP host unavailable");
      if (allowModelFallback && deps.fallbackLlm) return runHttpFallback(`host_offline (${cfg.harness})`, "host_offline", hostDev?.message ?? `本地电脑离线（${cfg.harness} 不可用）`);
      throw hostDev ?? new Error(why);
    }
    const currentRound = roundCounter++;
    deps.onBusy?.(currentRound > 0 ? "正在汇总结果…" : "正在思考…");

    const exposeRelayTools = req.tools.length > 0 && req.toolChoice !== "none";
    const disableNativeTools = shouldDisableAcpNativeTools(cfg.harness, req.tools.length > 0);
    const { stableSystem, volatileContext } = req.compiledSystem
      ? { stableSystem: String(req.compiledSystem.stable).trim(), volatileContext: req.compiledSystem.dynamic ? String(req.compiledSystem.dynamic).trim() : "" }
      : splitAcpStableSystemAndVolatileContext(req.system);
    const baseSystemWithTools = exposeRelayTools ? buildAcpSystemWithRelayToolProtocol(stableSystem, req.tools, { disableNativeTools }) : stableSystem;
    const systemWithTools =
      deps.senderDeviceContext && !baseSystemWithTools.includes(deps.senderDeviceContext)
        ? `${baseSystemWithTools}\n\n${deps.senderDeviceContext}`
        : baseSystemWithTools;
    const forceNewSession = req.forceNewSession === true;
    if (forceNewSession) {
      deps.clearStatefulSession?.(hostDev.id, deps.sessionKey, cfg.harness);
    }
    const statefulSession =
      !forceNewSession &&
      currentRound === 0 &&
      Boolean(deps.hasStatefulSession?.(hostDev.id, deps.sessionKey, cfg.harness));
    const prompt = formatAcpRoundPrompt(req.messages, currentRound, req.toolChoice, {
      statefulSession,
      forceNewSession,
      senderDeviceContext: deps.senderDeviceContext,
      volatileContext: currentRound === 0 || forceNewSession ? volatileContext : undefined,
      disableNativeTools,
    });
    const recoveryContext = buildAcpRecoveryContext(req.messages, currentRound, req.toolChoice, statefulSession, forceNewSession);
    const promptImages = extractAcpPromptImages(req.messages, forceNewSession ? 0 : currentRound, { statefulSession });
    const allowedNames = new Set(req.tools.map((t) => t.name));

    const streamId = `acps_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    let rawStreamedText = "";
    let emittedSafeLen = 0;
    let streamedReasoning = "";
    const seenToolSteps = new Map<string, SeenAcpToolState>();

    const explicit = autoFailoverOn && cfg.fallbacks?.length ? normalizeAcpFallbacksOnPrimarySwitch({
      nextHarness: cfg.harness, nextModel: cfg.model, existingFallbacks: cfg.fallbacks, autoFailover: true,
    }) : [];
    const effectiveFallbacks = !autoFailoverOn ? [] : explicit.length ? explicit
      : [...((await deps.resolveAutoFallbacks?.(hostDev.id, cfg.harness)) ?? [])];
    recheckRoute(hostDev);

    const effectiveEffort = (req.reasoningEffortOverride?.trim() || cfg.effort || "").trim();
    const effortMeta = {
      ...(cfg.effort ? { configuredEffort: cfg.effort } : {}),
      ...(effectiveEffort ? { effectiveEffort } : {}),
    };
    const clearCooldown = currentRound === 0 && deps.consumeClearCooldown?.() === true;
    const triedHarnesses = new Set<string>();
    const retriedEmptyHarnesses = new Set<string>();
    let attemptHarness = cfg.harness;
    let attemptModel = cfg.model ?? "";
    let attemptFallbacks = [...effectiveFallbacks];
    let attemptForceNew = forceNewSession;
    let attemptClearCooldown = clearCooldown;
    let res!: RpcResult<"acp.prompt">;
    let effectiveHarness = cfg.harness;
    let acpSteps: string[] = [];
    let usedModelLabel = "";

    const handleStreamEvent = (ev: AcpPromptStreamEvent) => {
      if (req.signal?.aborted) return;
      if (ev.kind === "reasoning") {
        if (!ev.delta) return;
        streamedReasoning += ev.delta;
        req.onReasoning?.(ev.delta);
        return;
      }
      if (ev.kind === "tool") {
        const status = normalizeAcpToolStatus(ev.status);
        const rawCallId = ev.toolCallId?.trim() || "";
        const prev = rawCallId ? seenToolSteps.get(rawCallId) : undefined;
        const incomingTitle = ev.title?.trim();
        const specificIncomingTitle = incomingTitle && incomingTitle !== ACP_GENERIC_TOOL_STEP_TITLE ? incomingTitle : undefined;
        const mergedRaw = {
          title: specificIncomingTitle ?? prev?.title ?? (incomingTitle || undefined),
          toolName: ev.toolName?.trim() || prev?.toolName,
          toolKind: ev.toolKind?.trim() || prev?.toolKind,
          detail: ev.detail?.trim() || prev?.detail,
        };
        const humanized = humanizeAcpToolStep(mergedRaw);
        const step: AssistantTraceStep = {
          id: rawCallId || `acp_step_${currentRound}_${humanized.title}`,
          title: humanized.title,
          ...(humanized.kind ? { kind: humanized.kind } : {}),
          ...(humanized.detail ? { detail: humanized.detail } : {}),
          status,
        };
        if (rawCallId) seenToolSteps.set(rawCallId, { ...mergedRaw, step });
        deps.onAcpToolStep?.(step);
        if (status === "running") deps.onBusy?.(`正在${humanized.baseTitle}…`);
        else if (status === "done") deps.onBusy?.("正在整理结果…");
        return;
      }
      if (ev.kind === "delta" && ev.delta) {
        rawStreamedText += ev.delta;
        const safePrefix = computeSafeStreamedTextPrefix(rawStreamedText);
        if (safePrefix.length > emittedSafeLen) {
          const nextSlice = safePrefix.slice(emittedSafeLen);
          emittedSafeLen = safePrefix.length;
          req.onText?.(nextSlice);
        }
      }
    };

    let attemptsRun = 0;
    for (let attemptIdx = 0; ; attemptIdx += 1) {
      attemptsRun = attemptIdx + 1;
      if (attemptIdx > 0) recheckRoute(hostDev);
      triedHarnesses.add(attemptHarness.toLowerCase());
      const attemptStreamId = attemptIdx === 0 ? streamId : `${streamId}_r${attemptIdx}`;
      const attemptIdleMs = deps.idleTimeoutMs ?? deps.timeoutMs;
      const attemptColdStart = !statefulSession || attemptForceNew || attemptIdx > 0;
      const attemptFirstTokenMs = resolveAcpFirstTokenTimeoutMs({
        idleTimeoutMs: attemptIdleMs,
        hardCeilingMs: deps.hardCeilingMs,
        coldStart: attemptColdStart,
        lightweight: req.adaptiveLightweightEffort === true,
      });
      try {
        res = await runAcpPromptWithHeartbeat({
          hostDeviceId: hostDev.id,
          sessionKey: deps.sessionKey,
          streamId: attemptStreamId,
          idleTimeoutMs: attemptIdleMs,
          firstTokenTimeoutMs: attemptFirstTokenMs,
          hardCeilingMs: deps.hardCeilingMs,
          signal: req.signal,
          callAcpPrompt: deps.callAcpPrompt,
          callAcpCancel: deps.callAcpCancel,
          registerStream: deps.registerStream,
          onStreamEvent: handleStreamEvent,
          onDeadlineExpired: (reason, beats, diag) => {
            deps.onEvent?.("warn", `ACP stream ${reason} after ${beats} heartbeat(s) [${attemptHarness}/${attemptModel || "default"} phase=${diag.phase} elapsed=${diag.elapsedMs}ms coldStart=${attemptColdStart}]`);
          },
          params: {
            sessionKey: deps.sessionKey,
            streamId: attemptStreamId,
            prompt,
            ...(recoveryContext ? { recoveryContext } : {}),
            ...(promptImages.length > 0 ? { images: promptImages } : {}),
            system: systemWithTools,
            harness: attemptHarness,
            model: attemptModel,
            effort: effectiveEffort,
            ...(attemptFallbacks.length ? { fallbacks: attemptFallbacks } : {}),
            fallbackToRelayModel: allowModelFallback,
            permissionMode: cfg.permissionMode ?? "auto",
            ...(disableNativeTools ? { disableNativeTools: true } : {}),
            ...(attemptClearCooldown ? { clearCooldown: true } : {}),
            ...(attemptForceNew ? { forceNewSession: true } : {}),
            timeoutMs: deps.timeoutMs,
          },
        });
      } catch (rpcErr) {
        if (req.signal?.aborted) throw rpcErr instanceof Error ? rpcErr : new Error("cancelled");
        deps.clearStatefulSession?.(hostDev.id, deps.sessionKey, attemptHarness);
        const zeroOutputMidStreamTimeout = rpcErr instanceof AcpStreamDeadlineError && rpcErr.beats > 0 && !rawStreamedText.trim() && seenToolSteps.size === 0;
        if (rpcErr instanceof AcpStreamDeadlineError && (rpcErr.beats === 0 || zeroOutputMidStreamTimeout)) {
          triedHarnesses.add(attemptHarness.toLowerCase());
          const deferStale = statefulSession && deps.shouldDeferFallbackOnStaleTimeout?.() === true;
          const picked = !deferStale && autoFailoverOn ? selectNextAcpFallbackCandidate(effectiveFallbacks, triedHarnesses) : null;
          if (picked) { attemptHarness = picked.next.harness!.trim(); attemptModel = picked.next.model ?? ""; attemptFallbacks = picked.remaining; attemptForceNew = true; attemptClearCooldown = false; rawStreamedText = ""; emittedSafeLen = 0; streamedReasoning = ""; deps.onBusy?.(formatAcpFallbackBusyLabel("first_token_timeout")); continue; }
          res = { ok: false, text: "", reason: "first_token_timeout", error: "first_token_timeout", fallbackToModelMode: allowModelFallback }; break;
        }
        deps.onEvent?.("warn", "ACP prompt delivery unconfirmed"); throw new AcpRouteFailure("unconfirmed");
      }

      if (!res.ok) break;
      effectiveHarness = res.usedHarness ?? attemptHarness;
      triedHarnesses.add(effectiveHarness.toLowerCase());
      acpSteps = Array.isArray(res.steps) ? [...res.steps] : [];
      if (res.fellBack && res.usedHarness) {
        const friendlyFallback = formatUserModelDisplayName(res.usedModel, { harnessId: res.usedHarness, fallback: res.usedHarness });
        acpSteps.unshift(`自动切换至 ${friendlyFallback}`);
      }
      usedModelLabel = `acp:${effectiveHarness}/${res.usedModel ?? attemptModel ?? "default"}`;

      const strippedNonEmpty = res.text.trim()
        ? (req.toolChoice === "none" ? stripModelToolCallMarkup(res.text).trim().length > 0 : (() => { const p = parseAcpStructuredToolCalls(res.text, allowedNames, `acp_r${currentRound}`); return p.calls.length > 0 || p.cleanText.trim().length > 0; })())
        : false;
      if (strippedNonEmpty) break;
      const realToolsRan = filterRealAcpToolSteps([
        ...[...seenToolSteps.values()].map((s) => s.step.title).filter(Boolean),
        ...acpSteps,
      ]);
      if (realToolsRan.length > 0 || currentRound > 0) break;

      // Empty round-0 reply with zero executed tools: switch to healthy ACP fallback if available,
      // else perform one deterministic fresh-session retry before seamless cloud fallback.
      deps.clearStatefulSession?.(hostDev.id, deps.sessionKey, effectiveHarness);
      deps.onEvent?.("warn", `ACP ${effectiveHarness} returned empty reply with zero tools on round 0`);
      const pickedEmpty = autoFailoverOn ? selectNextAcpFallbackCandidate(effectiveFallbacks, triedHarnesses) : null;
      if (pickedEmpty) {
        attemptHarness = pickedEmpty.next.harness!.trim(); attemptModel = pickedEmpty.next.model ?? ""; attemptFallbacks = pickedEmpty.remaining;
        attemptForceNew = true; attemptClearCooldown = false; rawStreamedText = ""; emittedSafeLen = 0; streamedReasoning = "";
        deps.onBusy?.(formatAcpFallbackBusyLabel("empty_reply"));
        continue;
      }
      const retryKey = effectiveHarness.toLowerCase();
      if (!retriedEmptyHarnesses.has(retryKey)) {
        retriedEmptyHarnesses.add(retryKey);
        attemptHarness = effectiveHarness; attemptModel = res.usedModel ?? attemptModel; attemptFallbacks = [];
        attemptForceNew = true; attemptClearCooldown = true; rawStreamedText = ""; emittedSafeLen = 0; streamedReasoning = "";
        deps.onBusy?.("本地智能体首次未返回内容，正在重试…");
        continue;
      }
      if (allowModelFallback && deps.fallbackLlm) {
        return runHttpFallback(`acp:${effectiveHarness}:empty_reply`, "empty_reply", formatAcpFallbackNoticeReason(effectiveHarness, "empty_reply"));
      }
      throw new Error(`本地智能体 ${effectiveHarness} 返回了空回复，请重试（empty_reply）`);
    }

    if (res.ok) {
      deps.markStatefulSession?.(hostDev.id, deps.sessionKey, effectiveHarness);
      if (res.sessionRotated) {
        deps.onSessionRotated?.({ harness: effectiveHarness, reason: res.sessionRotationReason });
      }
      deps.onEvent?.(
        "info",
        `acp.prompt ok on ${hostDev.name} via ${effectiveHarness}/${res.usedModel ?? cfg.model ?? "default"}${res.fellBack ? ` (fallback: ${res.fallbackReason ?? "yes"})` : ""}`,
      );
      if (acpSteps.length > 0) deps.onAcpSteps?.(acpSteps);

      if (res.text.trim()) {
        const parsed = req.toolChoice === "none"
          ? { calls: [], cleanText: stripModelToolCallMarkup(res.text) }
          : parseAcpStructuredToolCalls(res.text, allowedNames, `acp_r${currentRound}`);
        if (parsed.calls.length > 0) {
          const content: ContentBlock[] = parsed.cleanText.trim()
            ? [{ type: "text", text: parsed.cleanText.trim() }, ...parsed.calls] : parsed.calls;
          return { model: usedModelLabel, stopReason: "tool_use", ...effortMeta, ...(streamedReasoning ? { reasoning: streamedReasoning } : {}), content };
        }
        const cleanOut = parsed.cleanText;
        if (!cleanOut.trim()) {
          return { model: usedModelLabel, stopReason: "end_turn", ...effortMeta, ...(streamedReasoning ? { reasoning: streamedReasoning } : {}), content: [] };
        }
        if (emittedSafeLen === 0) req.onText?.(cleanOut);
        else if (cleanOut.startsWith(rawStreamedText.slice(0, emittedSafeLen)) && cleanOut.length > emittedSafeLen) req.onText?.(cleanOut.slice(emittedSafeLen));
        return { model: usedModelLabel, stopReason: "end_turn", ...effortMeta, ...(streamedReasoning ? { reasoning: streamedReasoning } : {}), content: [{ type: "text", text: cleanOut }] };
      }

      const uniqueCompleted = filterRealAcpToolSteps([
        ...[...seenToolSteps.values()].map((s) => s.step.title).filter(Boolean),
        ...acpSteps,
      ]);
      const gracefulText = uniqueCompleted.length > 0
        ? `已完成操作（${clip(oneLine(uniqueCompleted.slice(-2).join("；")), 120)}）。`
        : "相关步骤已处理完毕。";
      if (emittedSafeLen === 0) req.onText?.(gracefulText);
      return {
        model: usedModelLabel, stopReason: "end_turn", ...effortMeta,
        ...(streamedReasoning ? { reasoning: streamedReasoning } : {}),
        content: [{ type: "text", text: gracefulText }],
      };
    }

    const primaryFailureReason = res.reason ?? res.fallbackReason ?? res.error ?? "unavailable";
    const isStaleTimeoutFailure = primaryFailureReason === "first_token_timeout" || primaryFailureReason === "timeout";
    if (isStaleTimeoutFailure || primaryFailureReason === "process_exit" || primaryFailureReason === "resume_failed") {
      deps.clearStatefulSession?.(hostDev.id, deps.sessionKey, cfg.harness);
    }
    if (statefulSession && isStaleTimeoutFailure && deps.shouldDeferFallbackOnStaleTimeout?.() === true) {
      deps.onEvent?.(
        "warn",
        `ACP prompt failed [harness=${attemptHarness} model=${res.usedModel ?? (attemptModel || "default")} reason=${sanitizeAcpDiagReason(primaryFailureReason)} stage=stale_timeout_defer]`,
      );
      throw new Error(formatAcpFailureMessage(res, cfg.harness));
    }
    if (res.fallbackToModelMode === true && allowModelFallback && deps.fallbackLlm) {
      deps.onEvent?.("warn", `ACP returned fallbackToModelMode (${primaryFailureReason}); falling back to relay model mode`);
      return runHttpFallback(`acp:${cfg.harness}:${primaryFailureReason}`, primaryFailureReason, formatAcpFallbackNoticeReason(cfg.harness, primaryFailureReason));
    }
    const failureStage = attemptsRun > 1 ? "fallback_exhausted" : (currentRound > 0 ? "tool_round" : "primary");
    deps.onEvent?.(
      "warn",
      `ACP prompt failed [harness=${attemptHarness} model=${res.usedModel ?? (attemptModel || "default")} reason=${sanitizeAcpDiagReason(primaryFailureReason)} stage=${failureStage}]`,
    );
    throw new Error(formatAcpFailureMessage(res, cfg.harness));
  };
}
