/**
 * ACP structured tool-call guard & cross-turn tool continuity helpers.
 *
 * Shift-Left 3-Layer defense against raw `{"tool_calls":[...]}` leakage:
 *  - Layer 1 (`inheritCrossTurnTools`): carries forward recently used / unlocked /
 *    confirmation-implied tools across short confirmation turns ("是的", "好的", "确认").
 *  - Layer 2 (`extractAcpToolCallsWithGuard`): parses declared tools, dynamically permits
 *    legitimate system-registered tools on eligible owner turns (still routed through full
 *    SafetyBoundary + SingleOutboundGateway), and unconditionally strips unknown/disallowed
 *    raw `{"tool_calls":[...]}` JSON so it can NEVER leak into visible assistant prose.
 *  - Relay final gate (`sanitizeAssistantFinalReply`): guarantees no raw tool-call JSON
 *    envelope is ever persisted or broadcast to viewers.
 */
import {
  stripModelToolCallMarkup,
  stripRawToolCallJson,
  parseTextualToolCalls,
  type AssistantReachoutChannel,
} from "@herdr-pocket/protocol";
import { CHANNEL_REPLY_TOOL_MAP, CHANNEL_TOOL_NAMES } from "./channelTools.ts";
import type { ContentBlock } from "./llmTypes.ts";
import { isShortContinuationQuery } from "./promptCompiler.ts";
import { isExplicitReadOnlyUserQuery } from "./structuredTurnOutcomeVerifier.ts";

export interface GuardedAcpToolCallParseResult {
  calls: Array<Extract<ContentBlock, { type: "tool_use" }>>;
  cleanText: string;
  strippedToolCall: boolean;
  disallowedToolNames: string[];
}

const RAW_TOOL_CALLS_KEY_RE = /["']tool_calls?["']\s*:/;
const CONFIRMATION_CONTEXT_RE =
  /(?:确认|发(?:到|给|消息|过去|一下)|打个招呼|回复|那个群|群吗|群聊|要不要|是否|行不行|中枢里连着的群)/i;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

/**
 * Scans forward from `openBraceIdx` (`{`) to its matching closing `}`, accurately tracking
 * JSON string literals and backslash escapes so trailing prose containing `}` or strings
 * containing braces never break JSON extraction.
 */
export function findBalancedJsonObjectEnd(text: string, openBraceIdx: number): number {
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

interface CandidateExtraction {
  matchedEnvelope: boolean;
  calls: Array<Extract<ContentBlock, { type: "tool_use" }>>;
  disallowedNames: string[];
}

function inspectJsonToolCallsCandidate(
  candidate: string,
  allowedToolNames: ReadonlySet<string>,
  registeredToolNames: ReadonlySet<string> | undefined,
  seqPrefix: string,
): CandidateExtraction {
  let parsed: unknown;
  try {
    parsed = JSON.parse(candidate);
  } catch {
    return { matchedEnvelope: false, calls: [], disallowedNames: [] };
  }
  if (!isPlainObject(parsed) || !Array.isArray(parsed.tool_calls) || parsed.tool_calls.length === 0) {
    return { matchedEnvelope: false, calls: [], disallowedNames: [] };
  }
  const calls: Array<Extract<ContentBlock, { type: "tool_use" }>> = [];
  const disallowedNames: string[] = [];
  for (let i = 0; i < parsed.tool_calls.length; i += 1) {
    const raw = parsed.tool_calls[i];
    if (!isPlainObject(raw) || typeof raw.name !== "string") continue;
    const name = raw.name.trim();
    if (!name) continue;
    const permitted = allowedToolNames.has(name) || Boolean(registeredToolNames?.has(name));
    if (!permitted) {
      disallowedNames.push(name);
      continue;
    }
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
  return { matchedEnvelope: true, calls, disallowedNames };
}

function scrubRemainingToolCalls(raw: string): { text: string; stripped: boolean; names: string[] } {
  if (!RAW_TOOL_CALLS_KEY_RE.test(raw)) {
    return { text: raw, stripped: false, names: [] };
  }
  const res = stripRawToolCallJson(raw);
  return { text: res.text, stripped: res.strippedToolCall, names: [...res.toolNames] };
}

/**
 * Parses structured Relay tool-call envelopes emitted by local ACP harnesses with strict
 * leak-free guarantees:
 *  1. Extracts valid calls permitted by `allowedToolNames` (or optional `registeredToolNames`
 *     when eligible owner turns emit a legitimate Relay tool that was dynamically pruned).
 *  2. Strips any remaining/disallowed/truncated `{"tool_calls":[...]}` JSON via
 *     `stripRawToolCallJson` so raw tool-call JSON can NEVER leak into `cleanText`.
 */
export function extractAcpToolCallsWithGuard(
  rawText: string,
  allowedToolNames: ReadonlySet<string>,
  seqPrefix = "acp_call",
  registeredToolNames?: ReadonlySet<string>,
): GuardedAcpToolCallParseResult {
  const trimmed = rawText.trim();
  if (!trimmed) {
    return { calls: [], cleanText: rawText, strippedToolCall: false, disallowedToolNames: [] };
  }

  const effectiveAllowed = registeredToolNames?.size
    ? new Set<string>([...allowedToolNames, ...registeredToolNames])
    : allowedToolNames;

  if (RAW_TOOL_CALLS_KEY_RE.test(trimmed)) {
    if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
      const direct = inspectJsonToolCallsCandidate(trimmed, allowedToolNames, registeredToolNames, seqPrefix);
      if (direct.matchedEnvelope) {
        return {
          calls: direct.calls,
          cleanText: "",
          strippedToolCall: direct.calls.length === 0 || direct.disallowedNames.length > 0,
          disallowedToolNames: direct.disallowedNames,
        };
      }
    }

    const fenceRe = /```(?:json)?\s*([\s\S]*?)```/gi;
    let match: RegExpExecArray | null;
    while ((match = fenceRe.exec(rawText)) !== null) {
      const inner = (match[1] ?? "").trim();
      if (!RAW_TOOL_CALLS_KEY_RE.test(inner)) continue;
      const fenced = inspectJsonToolCallsCandidate(inner, allowedToolNames, registeredToolNames, seqPrefix);
      if (fenced.matchedEnvelope) {
        const remainder = `${rawText.slice(0, match.index)}${rawText.slice(match.index + match[0].length)}`.trim();
        const scrubbed = scrubRemainingToolCalls(remainder);
        return {
          calls: fenced.calls,
          cleanText: scrubbed.text,
          strippedToolCall: fenced.calls.length === 0 || fenced.disallowedNames.length > 0 || scrubbed.stripped,
          disallowedToolNames: [...new Set([...fenced.disallowedNames, ...scrubbed.names])],
        };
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
          const slice = inspectJsonToolCallsCandidate(
            rawText.slice(braceStart, braceEnd + 1).trim(),
            allowedToolNames,
            registeredToolNames,
            seqPrefix,
          );
          if (slice.matchedEnvelope) {
            const remainder = `${rawText.slice(0, braceStart)}${rawText.slice(braceEnd + 1)}`.trim();
            const scrubbed = scrubRemainingToolCalls(remainder);
            return {
              calls: slice.calls,
              cleanText: scrubbed.text,
              strippedToolCall: slice.calls.length === 0 || slice.disallowedNames.length > 0 || scrubbed.stripped,
              disallowedToolNames: [...new Set([...slice.disallowedNames, ...scrubbed.names])],
            };
          }
        }
        braceCursor = braceStart - 1;
      }
      searchPos = markerIdx + '"tool_calls"'.length;
    }

    // Fallback for malformed / truncated / single-quoted `tool_calls` JSON envelopes: never leak raw JSON.
    const fallbackScrub = scrubRemainingToolCalls(rawText);
    if (fallbackScrub.stripped) {
      return {
        calls: [],
        cleanText: stripModelToolCallMarkup(fallbackScrub.text),
        strippedToolCall: true,
        disallowedToolNames: fallbackScrub.names,
      };
    }
  }

  const textual = parseTextualToolCalls(rawText, effectiveAllowed, seqPrefix);
  const finalScrub = scrubRemainingToolCalls(textual.cleanText);
  return {
    calls: textual.calls,
    cleanText: finalScrub.text,
    strippedToolCall: finalScrub.stripped,
    disallowedToolNames: finalScrub.names,
  };
}

export interface CrossTurnToolContinuityInput {
  readonly userQuery: string;
  readonly recentTurnTools: readonly string[];
  readonly recentUnlockedChannelTools: readonly string[];
  readonly lastAssistantText?: string;
  readonly boundChannels?: readonly AssistantReachoutChannel[];
  readonly isExternalPartition?: boolean;
  readonly knownToolNames?: ReadonlySet<string>;
}

export interface CrossTurnToolContinuityResult {
  readonly stickyTools: Set<string>;
  readonly inheritedChannelTools: Set<string>;
}

/**
 * Carries forward active & confirmation-implied tools across consecutive owner turns
 * (especially short confirmations like "是的" / "好的" / "确认" / "发吧").
 */
export function inheritCrossTurnTools(input: CrossTurnToolContinuityInput): CrossTurnToolContinuityResult {
  const stickyTools = new Set<string>();
  const inheritedChannelTools = new Set<string>();
  if (input.isExternalPartition) {
    return { stickyTools, inheritedChannelTools };
  }
  for (const name of input.recentTurnTools) stickyTools.add(name);
  for (const name of input.recentUnlockedChannelTools) {
    inheritedChannelTools.add(name);
    stickyTools.add(name);
  }

  const priorText = (input.lastAssistantText ?? "").trim();
  const shortConfirm = isShortContinuationQuery(input.userQuery);
  if (priorText) {
    const tokenMatches = priorText.match(/\b[a-z][a-z0-9_]{2,47}\b/g) ?? [];
    for (const tok of tokenMatches) {
      if (CHANNEL_TOOL_NAMES.has(tok)) {
        inheritedChannelTools.add(tok);
        stickyTools.add(tok);
      } else if (input.knownToolNames?.has(tok)) {
        stickyTools.add(tok);
      }
    }
    if (shortConfirm && CONFIRMATION_CONTEXT_RE.test(priorText)) {
      const bound = new Set(input.boundChannels ?? []);
      const mentionsGroup = /群|group/i.test(priorText);
      const mentionsFeishu = /飞书|feishu|lark|中枢里连着的群|herdr pocket 助理/i.test(priorText);
      if ((bound.has("feishu") || mentionsFeishu) && mentionsGroup) {
        inheritedChannelTools.add(CHANNEL_REPLY_TOOL_MAP.feishu_group);
        stickyTools.add(CHANNEL_REPLY_TOOL_MAP.feishu_group);
      }
      if (bound.has("feishu") || /飞书|feishu|lark/i.test(priorText)) {
        inheritedChannelTools.add(CHANNEL_REPLY_TOOL_MAP.feishu_dm);
        stickyTools.add(CHANNEL_REPLY_TOOL_MAP.feishu_dm);
      }
      if (/微信|wechat/i.test(priorText)) {
        inheritedChannelTools.add(CHANNEL_REPLY_TOOL_MAP.wechat);
        stickyTools.add(CHANNEL_REPLY_TOOL_MAP.wechat);
      }
      if (/\bqq\b/i.test(priorText)) {
        inheritedChannelTools.add(CHANNEL_REPLY_TOOL_MAP.qq);
        stickyTools.add(CHANNEL_REPLY_TOOL_MAP.qq);
      }
      if (/企微|企业微信|wecom/i.test(priorText)) {
        inheritedChannelTools.add(CHANNEL_REPLY_TOOL_MAP.wecom);
        stickyTools.add(CHANNEL_REPLY_TOOL_MAP.wecom);
      }
      if (/钉钉|dingtalk/i.test(priorText)) {
        inheritedChannelTools.add(CHANNEL_REPLY_TOOL_MAP.dingtalk);
        stickyTools.add(CHANNEL_REPLY_TOOL_MAP.dingtalk);
      }
    }
  }

  return { stickyTools, inheritedChannelTools };
}

export const DISALLOWED_TOOL_CALL_FALLBACK_TEXT =
  "刚才那一步尝试调用的工具当前不可用，已拦截未执行；如需继续处理，请告诉我具体要执行的操作。";

/** Builds the set of system-registered legitimate Relay tool names eligible for dynamic ACP recovery on owner turns. */
export function buildEligibleRegisteredRelayToolNames(opts: {
  restricted: boolean;
  occasion: string;
  userQuery: string;
  readOnlyToolNames: ReadonlySet<string>;
  toolNameGroups: ReadonlyArray<Iterable<string>>;
  isExcluded?: (name: string) => boolean;
}): ReadonlySet<string> | undefined {
  if (opts.restricted) return undefined;
  const readOnlyOnly = opts.occasion === "text" && isExplicitReadOnlyUserQuery(opts.userQuery);
  const out = new Set<string>();
  for (const group of opts.toolNameGroups) {
    for (const name of group) {
      if (opts.isExcluded?.(name)) continue;
      if (readOnlyOnly && !opts.readOnlyToolNames.has(name)) continue;
      out.add(name);
    }
  }
  return out;
}

/** Final relay-side invariant ensuring raw `{"tool_calls":[...]}` never persists or reaches viewers. */
export function sanitizeAssistantFinalReply(raw: string): {
  text: string;
  strippedToolCall: boolean;
  toolNames: readonly string[];
} {
  if (!raw || !RAW_TOOL_CALLS_KEY_RE.test(raw)) {
    return { text: raw, strippedToolCall: false, toolNames: [] };
  }
  const stripped = stripRawToolCallJson(raw);
  if (!stripped.strippedToolCall) {
    return { text: raw, strippedToolCall: false, toolNames: [] };
  }
  return {
    text: stripped.text.trim() ? stripped.text : DISALLOWED_TOOL_CALL_FALLBACK_TEXT,
    strippedToolCall: true,
    toolNames: stripped.toolNames,
  };
}
