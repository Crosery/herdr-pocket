import { randomUUID } from "node:crypto";
import { ACP_CANCEL_RPC_TIMEOUT_MS, ACP_MAX_IMAGE_BASE64_CHARS, ACP_MAX_PROMPT_IMAGES, ASSISTANT_ATTACHMENT_LIMITS, formatUserModelDisplayName, normalizeAcpFallbacksOnPrimarySwitch, type AcpFallbackCandidate, type AcpPromptImageBlock, type AcpPromptStreamEvent, type AssistantAcpConfig, type AssistantTraceStep, type Device, type RpcParams, type RpcResult } from "@herdr-pocket/protocol";
import type { ContentBlock, Llm, LlmRequest, LlmResult, Msg, ToolDef } from "./llm.ts";
import { HANDOFF_MAX_PACKET_CHARS, HANDOFF_MESSAGE_PREFIX } from "./contextHandoff.ts";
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
  if (!trimmed || !trimmed.includes("tool_calls") || allowedToolNames.size === 0) {
    return { calls: [], cleanText: rawText };
  }

  // 1. Direct JSON body
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    const direct = tryExtractToolCallsFromJsonCandidate(trimmed, allowedToolNames, seqPrefix);
    if (direct) {
      return { calls: direct, cleanText: "" };
    }
  }

  // 2. Fenced ```json ... ``` or ``` ... ``` block
  const fenceRe = /```(?:json)?\s*([\s\S]*?)```/gi;
  let match: RegExpExecArray | null;
  while ((match = fenceRe.exec(rawText)) !== null) {
    const inner = (match[1] ?? "").trim();
    if (!inner.includes("tool_calls")) continue;
    const fencedCalls = tryExtractToolCallsFromJsonCandidate(inner, allowedToolNames, seqPrefix);
    if (fencedCalls) {
      const stripped = `${rawText.slice(0, match.index)}${rawText.slice(match.index + match[0].length)}`.trim();
      return { calls: fencedCalls, cleanText: stripped };
    }
  }

  // 3. Balanced JSON object containing "tool_calls" (string/escape aware; safe with trailing `}` in prose)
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
        const slice = rawText.slice(braceStart, braceEnd + 1).trim();
        const sliceCalls = tryExtractToolCallsFromJsonCandidate(slice, allowedToolNames, seqPrefix);
        if (sliceCalls) {
          const stripped = `${rawText.slice(0, braceStart)}${rawText.slice(braceEnd + 1)}`.trim();
          return { calls: sliceCalls, cleanText: stripped };
        }
      }
      braceCursor = braceStart - 1;
    }
    searchPos = markerIdx + '"tool_calls"'.length;
  }

  return { calls: [], cleanText: rawText };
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

  const candidate = rawStreamed.slice(0, cutAt);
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

function renderMessageContentText(content: Msg["content"]): string {
  if (typeof content === "string") return content;
  const parts: string[] = [];
  for (const block of content) {
    if (block.type === "text") {
      if (block.text.trim()) parts.push(block.text.trim());
    } else if (block.type === "tool_result") {
      const status = block.is_error ? "ERROR" : "OK";
      parts.push(`[工具返回 ${block.tool_use_id} (${status})]\n${block.content}`);
    } else if (block.type === "tool_use") {
      parts.push(`[已请求工具 ${block.name}] ${JSON.stringify(block.input ?? {})}`);
    } else if (block.type === "image") {
      parts.push(`[附带截图 ${block.mimeType}]`);
    }
  }
  return parts.join("\n\n");
}

/** Max character budget for preserved Handoff Packet messages inside cold-start ACP prompts. */
const ACP_HANDOFF_HISTORY_BUDGET_CHARS = HANDOFF_MAX_PACKET_CHARS + 200;

export function formatAcpRoundPrompt(
  messages: readonly Msg[],
  round: number,
  toolChoice?: "auto" | "none",
  opts?: {
    statefulSession?: boolean;
    forceNewSession?: boolean;
    senderDeviceContext?: string;
    volatileContext?: string;
    disableNativeTools?: boolean;
  },
): string {
  if (messages.length === 0) return "";
  const latest = messages[messages.length - 1]!;
  const latestText = renderMessageContentText(latest.content);
  const latestHasToolResult =
    Array.isArray(latest.content) && latest.content.some((b) => b.type === "tool_result");
  const isToolContinuation = round > 0 && (latestHasToolResult || toolChoice === "none");
  const includeHistoryContext = (!isToolContinuation || opts?.forceNewSession === true) && !opts?.statefulSession;

  const buildHistoryPrefix = (): string => {
    if (!includeHistoryContext || messages.length <= 1) return "";
    const allPrior = messages.slice(0, messages.length - 1);
    // Explicitly locate the most recent structured Handoff Packet so it is NEVER dropped when
    // messages.length >= 8 and NEVER truncated from 3,600 chars down to 1,200 chars.
    let handoffIdx = -1;
    for (let i = allPrior.length - 1; i >= 0; i -= 1) {
      const txt = renderMessageContentText(allPrior[i]!.content).trim();
      if (txt.startsWith(HANDOFF_MESSAGE_PREFIX)) {
        handoffIdx = i;
        break;
      }
    }
    const recentWindowStart = Math.max(0, allPrior.length - 6);
    const historyLines: string[] = [];
    if (handoffIdx >= 0) {
      const handoffMsg = allPrior[handoffIdx]!;
      const renderedHandoff = clip(
        renderMessageContentText(handoffMsg.content).trim(),
        ACP_HANDOFF_HISTORY_BUDGET_CHARS,
      );
      if (renderedHandoff) {
        historyLines.push(`${handoffMsg.role === "user" ? "用户" : "小羊"}:\n${renderedHandoff}`);
      }
    }
    for (let i = recentWindowStart; i < allPrior.length; i += 1) {
      if (i === handoffIdx) continue;
      const m = allPrior[i]!;
      const raw = renderMessageContentText(m.content).trim();
      if (!raw) continue;
      const rendered = clip(raw, raw.startsWith(HANDOFF_MESSAGE_PREFIX) ? ACP_HANDOFF_HISTORY_BUDGET_CHARS : 1200);
      historyLines.push(`${m.role === "user" ? "用户" : "小羊"}:\n${rendered}`);
    }
    if (!historyLines.length) return "";
    return `[近期对话上下文]\n${historyLines.join("\n\n")}\n\n`;
  };

  if (!isToolContinuation) {
    const volatileTrim = opts?.volatileContext?.trim() ?? "";
    const senderTrim = opts?.senderDeviceContext?.trim() ?? "";
    const volatilePrefix = volatileTrim ? `${volatileTrim}\n\n` : "";
    const senderPrefix = senderTrim && !volatileTrim.includes(senderTrim) ? `${senderTrim}\n\n` : "";
    const historyPrefix = buildHistoryPrefix();
    if (!historyPrefix) return `${volatilePrefix}${senderPrefix}${latestText}`;
    return `${historyPrefix}${volatilePrefix}[当前用户消息]\n${senderPrefix}${latestText}`;
  }

  const isolateNative = opts?.disableNativeTools !== false;
  const suffix =
    toolChoice === "none"
      ? isolateNative
        ? "\n\n请基于以上工具执行结果直接用自然中文给出最终回复，禁止调用内置 Shell/Bash/文件工具，也不要再输出 tool_calls JSON。"
        : "\n\n请基于以上工具执行结果直接用自然中文给出最终回复，不要再输出 tool_calls JSON。"
      : isolateNative
        ? "\n\n禁止调用内置 Shell/Bash/文件/搜索工具（严禁执行 true/grep 等命令）。如需继续调用中枢工具，请直接以纯文本输出 {\"tool_calls\":[...]} JSON；若已完成核查或操作，请直接用自然中文回复用户。"
        : "\n\n如需继续调用中枢工具，请直接以纯文本输出 {\"tool_calls\":[...]} JSON；若已完成核查或操作，请直接用自然中文回复用户。";
  const historyPrefix = buildHistoryPrefix();
  if (historyPrefix) {
    return `${historyPrefix}[当前工具执行结果]\n${latestText}${suffix}`;
  }
  return `${latestText}${suffix}`;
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

function formatAcpFailureMessage(res: RpcResult<"acp.prompt">, harness: string): string {
  const reason = res.reason ?? res.error;
  if (reason === "permission_required") {
    const toolLabel = res.permission?.title?.trim() || res.permission?.kind?.trim() || "敏感操作";
    return `本地智能体 ${harness} 需要确认权限（${toolLabel}），已暂停本轮执行（permission_required）`;
  }
  if (reason === "auth_required") {
    return `本地智能体 ${harness} 尚未登录，请先在终端完成登录后重试（auth_required）`;
  }
  if (reason === "harness_unavailable") {
    return `当前电脑未检测到可用的 ${harness} 程序（harness_unavailable）`;
  }
  if (reason === "cancelled") {
    return "cancelled";
  }
  return res.error || "本地智能体执行未返回内容";
}

function formatAcpFallbackBusyLabel(reason?: string): string {
  const clean = (reason ?? "").toLowerCase();
  if (/first_token_timeout|timed?[-_ ]?out|\btimeout\b|超时/.test(clean)) {
    return "本地智能体响应较慢，正在切换备用模型…";
  }
  if (/rate[ _-]?limit|quota|\b429\b/.test(clean)) {
    return "本地智能体额度受限，正在切换备用模型…";
  }
  if (clean === "host_offline") {
    return "本地电脑离线，正在切换备用模型…";
  }
  return "本地智能体暂不可用，正在切换备用模型…";
}

function formatAcpFallbackNoticeReason(harness: string, reason?: string): string {
  const clean = (reason ?? "").toLowerCase();
  if (/first_token_timeout|timed?[-_ ]?out|\btimeout\b|超时/.test(clean)) {
    return `本地智能体 ${harness} 响应超时`;
  }
  if (/rate[ _-]?limit|quota|\b429\b/.test(clean)) {
    return `本地智能体 ${harness} 限流或额度不足`;
  }
  if (clean === "model_unavailable") {
    return `本地智能体 ${harness} 所选模型不可用`;
  }
  if (clean === "tool_loop") {
    return `本地智能体 ${harness} 触发循环保护`;
  }
  return `本地智能体 ${harness} 不可用`;
}

export interface AcpBackedLlmDeps {
  sessionKey: string;
  timeoutMs: number;
  getAcpConfig: () => AssistantAcpConfig | undefined;
  resolveHostDevice: () => Device | undefined;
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

    const runHttpFallback = async (
      primaryTag: string,
      busyReason: string,
      noticeReasonLabel: string,
    ): Promise<LlmResult> => {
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

    const hostDev = deps.resolveHostDevice();
    if (!hostDev) {
      deps.onEvent?.(
        "warn",
        `ACP host unavailable; ${allowModelFallback && deps.fallbackLlm ? "falling back to model mode" : "failing"}`,
      );
      if (allowModelFallback && deps.fallbackLlm) {
        return runHttpFallback(
          `host_offline (${cfg.harness})`,
          "host_offline",
          `本地电脑离线（${cfg.harness} 不可用）`,
        );
      }
      throw new Error("当前没有在线的电脑可运行本地智能体");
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
    const promptImages = extractAcpPromptImages(req.messages, forceNewSession ? 0 : currentRound, { statefulSession });
    const allowedNames = new Set(req.tools.map((t) => t.name));

    const streamId = `acps_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    let rawStreamedText = "";
    let emittedSafeLen = 0;
    let streamedReasoning = "";
    const seenToolSteps = new Map<string, SeenAcpToolState>();

    let streamUnregistered = false;
    const rawUnregister = deps.registerStream?.(streamId, hostDev.id, (ev) => {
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
        const specificIncomingTitle =
          incomingTitle && incomingTitle !== ACP_GENERIC_TOOL_STEP_TITLE ? incomingTitle : undefined;
        const incomingToolName = ev.toolName?.trim() || undefined;
        const incomingToolKind = ev.toolKind?.trim() || undefined;
        const incomingDetail = ev.detail?.trim() || undefined;

        const mergedRaw = {
          title: specificIncomingTitle ?? prev?.title ?? (incomingTitle || undefined),
          toolName: incomingToolName ?? prev?.toolName,
          toolKind: incomingToolKind ?? prev?.toolKind,
          detail: incomingDetail ?? prev?.detail,
        };
        const humanized = humanizeAcpToolStep(mergedRaw);
        const stepId = rawCallId || `acp_step_${currentRound}_${humanized.title}`;
        const step: AssistantTraceStep = {
          id: stepId,
          title: humanized.title,
          ...(humanized.kind ? { kind: humanized.kind } : {}),
          ...(humanized.detail ? { detail: humanized.detail } : {}),
          status,
        };
        if (rawCallId) {
          seenToolSteps.set(rawCallId, { ...mergedRaw, step });
        }
        deps.onAcpToolStep?.(step);
        if (status === "running") {
          deps.onBusy?.(`正在${humanized.baseTitle}…`);
        } else if (status === "done") {
          deps.onBusy?.("正在整理结果…");
        }
        return;
      }
      if (ev.kind === "delta") {
        if (!ev.delta) return;
        rawStreamedText += ev.delta;
        const safePrefix = computeSafeStreamedTextPrefix(rawStreamedText);
        if (safePrefix.length > emittedSafeLen) {
          const nextSlice = safePrefix.slice(emittedSafeLen);
          emittedSafeLen = safePrefix.length;
          req.onText?.(nextSlice);
        }
      }
    });
    const unregister = () => {
      if (streamUnregistered) return;
      streamUnregistered = true;
      rawUnregister?.();
    };

    let cancelSent = false;
    let onAbort: (() => void) | undefined;
    let res: RpcResult<"acp.prompt">;
    const sanitizedExplicitFallbacks: AcpFallbackCandidate[] =
      autoFailoverOn && cfg.fallbacks?.length
        ? normalizeAcpFallbacksOnPrimarySwitch({
            nextHarness: cfg.harness,
            nextModel: cfg.model,
            existingFallbacks: cfg.fallbacks,
            autoFailover: true,
          })
        : [];
    const effectiveFallbacks: AcpFallbackCandidate[] = !autoFailoverOn
      ? []
      : sanitizedExplicitFallbacks.length
        ? sanitizedExplicitFallbacks
        : [...((await deps.resolveAutoFallbacks?.(hostDev.id, cfg.harness)) ?? [])];
    const clearCooldown = currentRound === 0 && deps.consumeClearCooldown?.() === true;
    try {
      const promptPromise = deps.callAcpPrompt(
        hostDev.id,
        {
          sessionKey: deps.sessionKey,
          streamId,
          prompt,
          ...(promptImages.length > 0 ? { images: promptImages } : {}),
          system: systemWithTools,
          harness: cfg.harness,
          model: cfg.model ?? "",
          effort: cfg.effort ?? "",
          ...(effectiveFallbacks.length ? { fallbacks: effectiveFallbacks } : {}),
          fallbackToRelayModel: allowModelFallback,
          permissionMode: cfg.permissionMode ?? "auto",
          ...(disableNativeTools ? { disableNativeTools: true } : {}),
          ...(clearCooldown ? { clearCooldown: true } : {}),
          ...(forceNewSession ? { forceNewSession: true } : {}),
          timeoutMs: deps.timeoutMs,
        },
        deps.timeoutMs + 5_000,
      );
      res = await (req.signal
        ? new Promise<RpcResult<"acp.prompt">>((resolve, reject) => {
            onAbort = () => {
              unregister();
              if (!cancelSent) {
                cancelSent = true;
                void Promise.resolve(
                  deps.callAcpCancel?.(hostDev.id, { sessionKey: deps.sessionKey }, ACP_CANCEL_RPC_TIMEOUT_MS),
                ).catch(() => {});
              }
              promptPromise.catch(() => {});
              reject(new Error("cancelled"));
            };
            if (req.signal!.aborted) {
              onAbort();
              return;
            }
            req.signal!.addEventListener("abort", onAbort, { once: true });
            promptPromise.then(resolve, reject);
          })
        : promptPromise);
    } catch (rpcErr) {
      if (req.signal?.aborted) {
        throw rpcErr instanceof Error ? rpcErr : new Error("cancelled");
      }
      if (
        allowModelFallback &&
        deps.fallbackLlm &&
        !(rpcErr instanceof Error && /permission_required|auth_required|cancelled/.test(rpcErr.message))
      ) {
        const rpcMsg = clip(oneLine((rpcErr as Error).message ?? String(rpcErr ?? "")), 160);
        const isRpcTimeout = /timed?[-_ ]?out|\btimeout\b|超时/i.test(rpcMsg);
        if (isRpcTimeout) {
          deps.clearStatefulSession?.(hostDev.id, deps.sessionKey, cfg.harness);
          if (statefulSession && deps.shouldDeferFallbackOnStaleTimeout?.() === true) {
            throw rpcErr;
          }
        }
        deps.onEvent?.(
          "warn",
          `ACP prompt failed (${rpcMsg}); falling back to relay model mode`,
        );
        return runHttpFallback(
          `acp_rpc_error (${cfg.harness}: ${rpcMsg})`,
          rpcMsg,
          formatAcpFallbackNoticeReason(cfg.harness, rpcMsg),
        );
      }
      throw rpcErr;
    } finally {
      if (onAbort && req.signal) {
        req.signal.removeEventListener("abort", onAbort);
      }
      unregister();
    }

    if (res.ok) {
      const effectiveHarness = res.usedHarness ?? cfg.harness;
      deps.markStatefulSession?.(hostDev.id, deps.sessionKey, effectiveHarness);
      if (res.sessionRotated) {
        deps.onSessionRotated?.({
          harness: effectiveHarness,
          reason: res.sessionRotationReason,
        });
      }

      const acpSteps = Array.isArray(res.steps) ? [...res.steps] : [];
      if (res.fellBack && res.usedHarness) {
        const friendlyFallback = formatUserModelDisplayName(res.usedModel, {
          harnessId: res.usedHarness,
          fallback: res.usedHarness,
        });
        acpSteps.unshift(`自动切换至 ${friendlyFallback}`);
      }
      const usedModelLabel = `acp:${effectiveHarness}/${res.usedModel ?? cfg.model ?? "default"}`;
      deps.onEvent?.(
        "info",
        `acp.prompt ok on ${hostDev.name} via ${effectiveHarness}/${res.usedModel ?? cfg.model ?? "default"}${res.fellBack ? ` (fallback: ${res.fallbackReason ?? "yes"})` : ""}`,
      );
      if (acpSteps.length > 0) {
        deps.onAcpSteps?.(acpSteps);
      }

      if (res.text.trim()) {
        const parsed =
          req.toolChoice === "none"
            ? { calls: [], cleanText: res.text }
            : parseAcpStructuredToolCalls(res.text, allowedNames, `acp_r${currentRound}`);

        if (parsed.calls.length > 0) {
          const content: ContentBlock[] = [];
          if (parsed.cleanText.trim()) {
            content.push({ type: "text", text: parsed.cleanText.trim() });
          }
          content.push(...parsed.calls);
          return {
            model: usedModelLabel,
            stopReason: "tool_use",
            ...(streamedReasoning ? { reasoning: streamedReasoning } : {}),
            content,
          };
        }

        if (emittedSafeLen === 0) {
          req.onText?.(res.text);
        } else if (res.text.startsWith(rawStreamedText.slice(0, emittedSafeLen)) && res.text.length > emittedSafeLen) {
          req.onText?.(res.text.slice(emittedSafeLen));
        }
        return {
          model: usedModelLabel,
          stopReason: "end_turn",
          ...(streamedReasoning ? { reasoning: streamedReasoning } : {}),
          content: [{ type: "text", text: res.text }],
        };
      }

      // Graceful empty-text completion: when native or Relay tool steps completed (or turn settled ok),
      // avoid crashing the whole turn with a hard error.
      const completedStepLabels = [
        ...[...seenToolSteps.values()].map((s) => s.step.title).filter(Boolean),
        ...acpSteps.filter(Boolean),
      ];
      const uniqueCompleted = [...new Set(completedStepLabels)];
      const gracefulText =
        uniqueCompleted.length > 0
          ? `已完成操作（${clip(oneLine(uniqueCompleted.slice(-2).join("；")), 120)}），没有额外输出文字。`
          : currentRound > 0
            ? "刚才的操作已经执行完了，没有额外补充说明。"
            : streamedReasoning.trim()
              ? clip(oneLine(streamedReasoning.trim()), 200)
              : "刚才没有返回文字结果，可以再说一声我重新跑一遍。";
      if (emittedSafeLen === 0) {
        req.onText?.(gracefulText);
      }
      return {
        model: usedModelLabel,
        stopReason: "end_turn",
        ...(streamedReasoning ? { reasoning: streamedReasoning } : {}),
        content: [{ type: "text", text: gracefulText }],
      };
    }

    const primaryFailureReason = res.reason ?? res.fallbackReason ?? res.error ?? "unavailable";
    const isStaleTimeoutFailure =
      primaryFailureReason === "first_token_timeout" || primaryFailureReason === "timeout";
    if (isStaleTimeoutFailure || primaryFailureReason === "process_exit") {
      deps.clearStatefulSession?.(hostDev.id, deps.sessionKey, cfg.harness);
    }

    // Prefer one clean fresh-session ACP handoff retry before falling back to cloud HTTP LLM
    // when an auto-resumed stateful session times out on round 0.
    if (statefulSession && isStaleTimeoutFailure && deps.shouldDeferFallbackOnStaleTimeout?.() === true) {
      throw new Error(formatAcpFailureMessage(res, cfg.harness));
    }

    if (res.fallbackToModelMode === true && allowModelFallback && deps.fallbackLlm) {
      deps.onEvent?.(
        "warn",
        `ACP returned fallbackToModelMode (${primaryFailureReason}); falling back to relay model mode`,
      );
      return runHttpFallback(
        `acp:${cfg.harness}:${primaryFailureReason}`,
        primaryFailureReason,
        formatAcpFallbackNoticeReason(cfg.harness, primaryFailureReason),
      );
    }

    // Thrown outside the RPC transport try/catch so explicit non-retryable responses
    // (fallbackToModelMode !== true) never fall back silently to the Relay model.
    throw new Error(formatAcpFailureMessage(res, cfg.harness));
  };
}
