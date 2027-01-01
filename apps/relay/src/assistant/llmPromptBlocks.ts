/**
 * Wire-level prompt block compilation, volatile splitting, blank-block filtering,
 * and byte-locked system prompt assembly shared by HTTP (`llm.ts`) and ACP (`acpLlmBridge.ts`).
 */
import { estimateTextTokens } from "./contextHandoff.ts";
import type { Llm, LlmConfig, LlmRequest, LlmResult, Msg, ToolDef } from "./llmTypes.ts";
import { escapeTagPayload, type CompiledSystemPrompt } from "./promptBoundary.ts";

/**
 * Anthropic Messages prompt-caching minimum standalone system-block threshold (1,024 tokens,
 * aligned with Claude Sonnet/Opus prompt-caching floor). Slimmed prompts (~1,700+ tokens) cross
 * this floor and emit structured `cache_control` blocks, while minimal 1-line custom prompts stay strings.
 */
export const ANTHROPIC_MIN_CACHEABLE_PROMPT_TOKENS = 1_024;
/** Anthropic ephemeral prompt-cache control marker (`5m` TTL). */
export const ANTHROPIC_EPHEMERAL_CACHE_CONTROL = { type: "ephemeral" } as const;
/** Section header attached to the tail of the last user message on the wire for stripped volatile context. */
export const WIRE_VOLATILE_CONTEXT_HEADER = "[本轮实时上下文]";

const WIRE_VOLATILE_STATUS_HEADING_RE = /^(?:# 现况[（(][^\n]*[）)]|# 本轮实时上下文)\s*$/;
const WIRE_VOLATILE_RECALLED_MEMORY_HEADER_RE = /^当前话题联想到的记忆：\s*$/;
const WIRE_MEMORY_SECTION_HEADING_RE = /^# 关于你我记着的事\s*$/;
const WIRE_MEMORY_BOUNDARY_LINE_RE = /^使用边界：/;
const WIRE_VOLATILE_ORIGIN_TAG_RE = /^\[(?:来源渠道|消息来源元数据)[：:]/;
const WIRE_VOLATILE_SENDER_DEVICE_TAG_RE = /^\[当前消息发送设备[：:]/;
const WIRE_VOLATILE_TIER2_DIRECTIVE_RE = /^-\s*\*\*本轮已检测到\s*Tier\s*2\s*紧急信号/;

export interface WireSplitSystemResult {
  stableSystem: string;
  volatileContext: string;
}

/** Structured chat request natively accepting branded `CompiledSystemPrompt` or legacy `string`. */
export type LlmChatRequest = Omit<LlmRequest, "system"> & {
  system: CompiledSystemPrompt | string;
};

/** High-level LLM client wrapper accepting `CompiledSystemPrompt | string` on `.chat()`. */
export interface LlmClient {
  chat(req: LlmChatRequest): Promise<LlmResult>;
  readonly raw: Llm;
}

export function isCompiledSystemPrompt(value: unknown): value is CompiledSystemPrompt {
  return Boolean(
    value &&
      typeof value === "object" &&
      typeof (value as { stable?: unknown }).stable === "string",
  );
}

/** Wraps a raw `Llm` function into an `LlmClient` accepting `CompiledSystemPrompt | string`. */
export function wrapLlmClient(raw: Llm): LlmClient {
  return {
    raw,
    chat(req: LlmChatRequest): Promise<LlmResult> {
      if (isCompiledSystemPrompt(req.system)) {
        const compiled = req.system;
        const stableTrim = String(compiled.stable).trim();
        const dynamicTrim = compiled.dynamic ? String(compiled.dynamic).trim() : "";
        return raw({
          ...req,
          system: dynamicTrim ? `${stableTrim}\n\n${dynamicTrim}` : stableTrim,
          compiledSystem: compiled,
          compiledDynamicPlacement: req.compiledDynamicPlacement ?? "system_block",
        });
      }
      return raw({ ...req, system: req.system });
    },
  };
}

/**
 * Deterministically separates byte-stable system instructions from per-minute / per-turn volatile
 * blocks strictly at the HTTP wire serialization boundary.
 */
export function splitWireStableSystemAndVolatileContext(system: string): WireSplitSystemResult {
  if (!system) return { stableSystem: "", volatileContext: "" };
  const lines = system.split("\n");
  const stableLines: string[] = [];
  const volatileChunks: string[] = [];

  const collapseEmptyMemoryShell = (nextIdx: number): number => {
    let lastNonEmptyIdx = stableLines.length - 1;
    while (lastNonEmptyIdx >= 0 && stableLines[lastNonEmptyIdx]!.trim() === "") {
      lastNonEmptyIdx -= 1;
    }
    if (
      lastNonEmptyIdx >= 0 &&
      WIRE_MEMORY_SECTION_HEADING_RE.test(stableLines[lastNonEmptyIdx]!) &&
      nextIdx < lines.length &&
      WIRE_MEMORY_BOUNDARY_LINE_RE.test(lines[nextIdx]!)
    ) {
      stableLines.splice(lastNonEmptyIdx);
      volatileChunks.push(lines[nextIdx]!.trim());
      return nextIdx + 1;
    }
    return nextIdx;
  };

  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    const trimmed = line.trim();

    if (WIRE_VOLATILE_STATUS_HEADING_RE.test(line)) {
      const chunk: string[] = [line];
      i += 1;
      while (
        i < lines.length &&
        !/^#{1,6}\s+/.test(lines[i]!) &&
        !WIRE_VOLATILE_ORIGIN_TAG_RE.test(lines[i]!.trim()) &&
        !WIRE_VOLATILE_SENDER_DEVICE_TAG_RE.test(lines[i]!.trim())
      ) {
        chunk.push(lines[i]!);
        i += 1;
      }
      const text = chunk.join("\n").trim();
      if (text) volatileChunks.push(text);
      i = collapseEmptyMemoryShell(i);
      continue;
    }

    if (WIRE_VOLATILE_RECALLED_MEMORY_HEADER_RE.test(line)) {
      const chunk: string[] = [line];
      i += 1;
      while (i < lines.length) {
        const nextLine = lines[i]!;
        const nextTrimmed = nextLine.trim();
        if (
          WIRE_MEMORY_BOUNDARY_LINE_RE.test(nextLine) ||
          /^#{1,6}\s+/.test(nextLine) ||
          WIRE_VOLATILE_ORIGIN_TAG_RE.test(nextTrimmed) ||
          WIRE_VOLATILE_SENDER_DEVICE_TAG_RE.test(nextTrimmed) ||
          nextTrimmed === ""
        ) {
          break;
        }
        chunk.push(nextLine);
        i += 1;
      }
      const text = chunk.join("\n").trim();
      if (text) volatileChunks.push(text);
      i = collapseEmptyMemoryShell(i);
      continue;
    }

    if (
      WIRE_VOLATILE_ORIGIN_TAG_RE.test(trimmed) ||
      WIRE_VOLATILE_SENDER_DEVICE_TAG_RE.test(trimmed) ||
      WIRE_VOLATILE_TIER2_DIRECTIVE_RE.test(trimmed)
    ) {
      volatileChunks.push(line);
      i += 1;
      continue;
    }

    stableLines.push(line);
    i += 1;
  }

  if (volatileChunks.length === 0) {
    return { stableSystem: system, volatileContext: "" };
  }

  const stableSystem = stableLines
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  const volatileContext = volatileChunks.join("\n\n").trim();
  return { stableSystem, volatileContext };
}

function hasMsgToolResultBlock(msg: Msg): boolean {
  return Array.isArray(msg.content) && msg.content.some((b) => b.type === "tool_result");
}

/** Attaches stripped per-turn volatile context to the tail of the last non-tool-result user message. */
export function injectVolatileContextIntoWireMessages(messages: readonly Msg[], volatileContext: string): Msg[] {
  const cleanVolatile = escapeTagPayload(volatileContext.trim());
  if (!cleanVolatile) return [...messages];

  const out = [...messages];
  let targetIdx = -1;
  for (let i = out.length - 1; i >= 0; i -= 1) {
    if (out[i]!.role === "user" && !hasMsgToolResultBlock(out[i]!)) {
      targetIdx = i;
      break;
    }
  }
  if (targetIdx < 0) {
    for (let i = out.length - 1; i >= 0; i -= 1) {
      if (out[i]!.role === "user") {
        targetIdx = i;
        break;
      }
    }
  }
  const blockText = `${WIRE_VOLATILE_CONTEXT_HEADER}\n${cleanVolatile}`;
  if (targetIdx < 0) {
    out.push({ role: "user", content: blockText });
    return out;
  }
  const target = out[targetIdx]!;
  if (typeof target.content === "string") {
    out[targetIdx] = {
      ...target,
      content: target.content ? `${target.content}\n\n${blockText}` : blockText,
    };
  } else {
    out[targetIdx] = {
      ...target,
      content: [...target.content, { type: "text", text: blockText }],
    };
  }
  return out;
}

/** Sorts tool definitions canonically by ASCII name so tool-declaration prefixes remain byte-identical. */
export function sortToolsDeterministically(tools: readonly ToolDef[]): ToolDef[] {
  if (tools.length <= 1) return [...tools];
  return [...tools].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

export interface PreparedWirePayloadInputs {
  stableSystem: string;
  dynamicSystemBlock: string;
  volatileContext: string;
  wireMessages: Msg[];
  sortedTools: ToolDef[];
  explicitCompiledBlock: boolean;
}

/** Prepares sanitized, blank-trimmed system & message inputs for HTTP wire serialization. */
export function prepareWirePayloadInputs(req: LlmRequest): PreparedWirePayloadInputs {
  const sortedTools = sortToolsDeterministically(req.tools);
  if (req.compiledSystem) {
    const stableSystem = String(req.compiledSystem.stable).trim();
    const dynamicRaw = req.compiledSystem.dynamic
      ? escapeTagPayload(String(req.compiledSystem.dynamic).trim())
      : "";
    if (req.compiledDynamicPlacement === "system_block") {
      return {
        stableSystem,
        dynamicSystemBlock: dynamicRaw,
        volatileContext: "",
        wireMessages: [...req.messages],
        sortedTools,
        explicitCompiledBlock: true,
      };
    }
    const wireMessages = injectVolatileContextIntoWireMessages(req.messages, dynamicRaw);
    return {
      stableSystem,
      dynamicSystemBlock: "",
      volatileContext: dynamicRaw,
      wireMessages,
      sortedTools,
      explicitCompiledBlock: false,
    };
  }
  const { stableSystem, volatileContext } = splitWireStableSystemAndVolatileContext(req.system);
  const safeVolatile = volatileContext ? escapeTagPayload(volatileContext) : "";
  const wireMessages = injectVolatileContextIntoWireMessages(req.messages, safeVolatile);
  return {
    stableSystem: stableSystem.trim(),
    dynamicSystemBlock: "",
    volatileContext: safeVolatile,
    wireMessages,
    sortedTools,
    explicitCompiledBlock: false,
  };
}

/**
 * Builds the Anthropic `system` field while guaranteeing zero whitespace-only text blocks
 * (preventing Anthropic HTTP 400 invalid blank text block rejections).
 */
export function buildAnthropicSystemPayload(
  prepared: Pick<PreparedWirePayloadInputs, "stableSystem" | "dynamicSystemBlock" | "explicitCompiledBlock">,
  useCacheControl: boolean,
): string | Array<{ type: "text"; text: string; cache_control?: typeof ANTHROPIC_EPHEMERAL_CACHE_CONTROL }> {
  const stable = prepared.stableSystem.trim();
  const dynamic = prepared.dynamicSystemBlock.trim();
  const shouldEmitBlocks =
    useCacheControl &&
    Boolean(stable) &&
    (prepared.explicitCompiledBlock || estimateTextTokens(stable) >= ANTHROPIC_MIN_CACHEABLE_PROMPT_TOKENS);

  if (shouldEmitBlocks) {
    const blocks: Array<{ type: "text"; text: string; cache_control?: typeof ANTHROPIC_EPHEMERAL_CACHE_CONTROL }> = [
      { type: "text", text: stable, cache_control: ANTHROPIC_EPHEMERAL_CACHE_CONTROL },
    ];
    if (dynamic) {
      blocks.push({ type: "text", text: dynamic });
    }
    return blocks;
  }
  return joinByteLockedSystemPrompt(stable, dynamic);
}

/** Joins byte-locked stable prefix + optional non-empty dynamic suffix for OpenAI/Gemini/Ollama. */
export function joinByteLockedSystemPrompt(stableSystem: string, dynamicSystemBlock: string): string {
  const stable = stableSystem.trim();
  const dynamic = dynamicSystemBlock.trim();
  if (stable && dynamic) return `${stable}\n\n${dynamic}`;
  return stable || dynamic;
}

/** Re-exported type helper so callers importing `LlmConfig` via `llmPromptBlocks` stay decoupled. */
export type { LlmConfig };
